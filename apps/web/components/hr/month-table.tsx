"use client";

import { formatMinor, type HrMonthPersonRow, type HrMonthRoute, type HrRouteFunding } from "@ocw/contracts";
import { ArrowRightLeft, ChevronDown } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Button } from "@/components/ui/button";
import { lineSourceLabel, payByLabel, peopleCount, routeKindLabel, totalsLine } from "@/lib/hr-format";
import { cn } from "@/lib/utils";
import { HR_TABLE, HrSection, TOUCH } from "./hr-section";

/**
 * 07.19-18 (D-05, D-11, D-21, UI patterns): one route of the pay run. People sit in a plain table (stacked rows on
 * phones) closed by a subtotal row; each row's "Show breakdown" reveals the engine's lines and their source, verbatim.
 * The funding (counter-value + commission, its rate and source) is its own row under the table, never mixed with the
 * people. Every amount is the API's, formatted by contracts' `formatMinor`; nothing is added up here.
 */

export const FUNDING_ROW_TEST_ID = "hr-month-funding";

/** "7,602.93 EUR counter-value + 38.01 EUR commission = 7,640.94 EUR" (the API's three numbers, formatted). */
export function fundingSentence(funding: HrRouteFunding | null): string {
  if (!funding) return "";
  const counter = formatMinor(funding.counterValueMinor, funding.currency);
  if (funding.commissionMinor === 0) return `${counter} counter-value, no commission`;
  const commission = formatMinor(funding.commissionMinor, funding.currency);
  return `${counter} counter-value + ${commission} commission = ${formatMinor(funding.totalMinor, funding.currency)}`;
}

const bdId = (scope: string, routeKey: string, personId: string) => `hr-bd-${scope}-${routeKey}-${personId}`;

function BreakdownToggle({
  open,
  controls,
  onToggle,
  name,
  className,
}: {
  open: boolean;
  controls: string;
  onToggle: () => void;
  name: string;
  className?: string;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      aria-expanded={open}
      aria-controls={controls}
      aria-label={`${open ? "Hide" : "Show"} breakdown for ${name}`}
      onClick={onToggle}
      className={cn(TOUCH, "text-muted-foreground hover:text-foreground", className)}
    >
      <ChevronDown aria-hidden className={cn("transition-transform", open && "rotate-180")} />
      {open ? "Hide breakdown" : "Show breakdown"}
    </Button>
  );
}

/** The engine's lines of one person: breakdown, source and amount, as stored. */
function BreakdownList({ row, id }: { row: HrMonthPersonRow; id: string }) {
  return (
    <ul id={id} className="grid gap-1.5 rounded-lg border bg-muted/30 px-3 py-2.5 text-[13px]">
      {row.lines.map((l, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: engine lines have no id; their order is the stored order
        <li key={i} className="grid grid-cols-[1fr_auto] items-baseline gap-x-3 gap-y-0.5">
          <span className="min-w-0 break-words">{l.breakdown}</span>
          <span className="text-right font-medium tabular-nums">
            {formatMinor(l.amountMinor, l.currency)}
          </span>
          <span className="text-muted-foreground text-xs">{lineSourceLabel(l.source)}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * A table of people (from `sm`) and the same rows stacked (phones). `subtotal` closes both with the API's totals.
 * `extra` renders one more column per row (the "vs last month" difference).
 */
export function MonthPeopleTable({
  caption,
  routeKey,
  people,
  subtotal,
  defaultExpanded = [],
  extra,
}: {
  caption: string;
  routeKey: string;
  people: readonly HrMonthPersonRow[];
  subtotal?: { label: string; totals: HrMonthRoute["pay"] };
  defaultExpanded?: readonly string[];
  extra?: { header: string; cell: (row: HrMonthPersonRow) => ReactNode };
}) {
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set(defaultExpanded));
  const toggle = (id: string) =>
    setOpen((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const cols = extra ? 4 : 3;
  return (
    <>
      <div className={HR_TABLE.wrap}>
        <table className={HR_TABLE.table}>
          <caption className="sr-only">{caption}</caption>
          <thead className={HR_TABLE.head}>
            <tr>
              <th scope="col" className={HR_TABLE.th}>
                Person
              </th>
              <th scope="col" className={cn(HR_TABLE.th, "text-right")}>
                Pay
              </th>
              {extra ? (
                <th scope="col" className={cn(HR_TABLE.th, "text-right")}>
                  {extra.header}
                </th>
              ) : null}
              <th scope="col" className={cn(HR_TABLE.th, "w-px text-right")}>
                <span className="sr-only">Breakdown</span>
              </th>
            </tr>
          </thead>
          <tbody className={HR_TABLE.body}>
            {people.map((row) => {
              const isOpen = open.has(row.personId);
              const id = bdId("t", routeKey, row.personId);
              return [
                <tr key={row.personId} data-testid="hr-month-person">
                  <th scope="row" className={cn(HR_TABLE.td, "text-left font-medium")}>
                    {row.displayName}
                  </th>
                  <td className={cn(HR_TABLE.td, "whitespace-nowrap text-right tabular-nums")}>
                    {totalsLine(row.totals)}
                  </td>
                  {extra ? (
                    <td className={cn(HR_TABLE.td, "whitespace-nowrap text-right")}>{extra.cell(row)}</td>
                  ) : null}
                  <td className={cn(HR_TABLE.td, "py-1.5 text-right")}>
                    <BreakdownToggle
                      open={isOpen}
                      controls={id}
                      name={row.displayName}
                      onToggle={() => toggle(row.personId)}
                    />
                  </td>
                </tr>,
                isOpen ? (
                  <tr key={`${row.personId}-bd`} className="border-t-0">
                    <td colSpan={cols} className="px-4 pt-0 pb-3 sm:px-5">
                      <BreakdownList row={row} id={id} />
                    </td>
                  </tr>
                ) : null,
              ];
            })}
          </tbody>
          {subtotal ? (
            <tfoot className="border-t-2 bg-muted/20">
              <tr>
                <th scope="row" className={cn(HR_TABLE.td, "text-left font-semibold")}>
                  {subtotal.label}
                </th>
                <td className={cn(HR_TABLE.td, "whitespace-nowrap text-right font-semibold tabular-nums")}>
                  {totalsLine(subtotal.totals)}
                </td>
                <td colSpan={cols - 2} />
              </tr>
            </tfoot>
          ) : null}
        </table>
      </div>
      <ul className={HR_TABLE.stacked} aria-label={caption}>
        {people.map((row) => {
          const isOpen = open.has(row.personId);
          const id = bdId("m", routeKey, row.personId);
          return (
            <li key={row.personId} className="grid gap-2 px-4 py-3">
              <div className="flex items-baseline justify-between gap-3">
                <span className="min-w-0 font-medium">{row.displayName}</span>
                <span className="shrink-0 text-right font-medium tabular-nums">{totalsLine(row.totals)}</span>
              </div>
              {extra ? (
                <div className="flex items-baseline justify-between gap-3 text-[13px]">
                  <span className="text-muted-foreground">{extra.header}</span>
                  <span>{extra.cell(row)}</span>
                </div>
              ) : null}
              <BreakdownToggle
                open={isOpen}
                controls={id}
                name={row.displayName}
                onToggle={() => toggle(row.personId)}
                className="w-full justify-start border"
              />
              {isOpen ? <BreakdownList row={row} id={id} /> : null}
            </li>
          );
        })}
        {subtotal ? (
          <li className="flex items-baseline justify-between gap-3 bg-muted/20 px-4 py-3 font-semibold">
            <span>{subtotal.label}</span>
            <span className="text-right tabular-nums">{totalsLine(subtotal.totals)}</span>
          </li>
        ) : null}
      </ul>
    </>
  );
}

/** The route's funding, apart from the people: the sentence, then the rate line and the commission line as stored. */
function FundingRow({ route, action }: { route: HrMonthRoute; action?: ReactNode }) {
  const missing = route.fundingStatus === "rate_missing";
  return (
    <div
      data-testid={FUNDING_ROW_TEST_ID}
      className={cn(
        "grid gap-2 border-t px-4 py-3.5 sm:grid-cols-[auto_1fr_auto] sm:items-start sm:gap-4 sm:px-5",
        missing ? "bg-amber-50/70 dark:bg-amber-400/5" : "bg-muted/25",
      )}
    >
      <div className="flex items-center gap-2 font-semibold text-sm">
        <ArrowRightLeft aria-hidden className="size-4 text-muted-foreground" />
        Funding
      </div>
      <div className="grid min-w-0 gap-1 text-sm">
        {route.funding ? (
          <>
            <p className="font-medium tabular-nums">{fundingSentence(route.funding)}</p>
            {route.funding.breakdown.map((b) => (
              <p key={b} className="break-words text-muted-foreground text-xs">
                {b}
              </p>
            ))}
          </>
        ) : (
          <p className="text-amber-800 dark:text-amber-300">
            Exchange rate missing. The funding is worked out once a rate is in.
          </p>
        )}
      </div>
      {action ? <div className="flex max-sm:[&>*]:w-full">{action}</div> : null}
    </div>
  );
}

/** One route's section: heading, people table with subtotal, then the funding row when the route has one. */
export function MonthRouteTable({
  route,
  period,
  defaultExpanded,
  extra,
  fundingAction,
}: {
  route: HrMonthRoute;
  period?: string;
  defaultExpanded?: readonly string[];
  extra?: { header: string; cell: (row: HrMonthPersonRow) => ReactNode };
  fundingAction?: ReactNode;
}) {
  const kind = routeKindLabel(route.kind);
  const payBy = period ? payByLabel(period, route.payByDay) : `day ${route.payByDay}`;
  return (
    <HrSection
      title={route.name}
      description={`${kind} · ${peopleCount(route.headcount)} · Pay by ${payBy}`}
      testId={`hr-month-route-${route.routeId}`}
      bodyClassName="p-0 sm:p-0"
    >
      <MonthPeopleTable
        caption={`${route.name} · ${kind}`}
        routeKey={route.routeId}
        people={route.people}
        subtotal={{ label: `Subtotal · ${peopleCount(route.people.length)}`, totals: route.pay }}
        defaultExpanded={defaultExpanded}
        extra={extra}
      />
      {route.funding || route.fundingStatus === "rate_missing" ? (
        <FundingRow route={route} action={fundingAction} />
      ) : null}
    </HrSection>
  );
}
