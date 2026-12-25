"use client";

import type { ReactNode } from "react";
import { type ChartData, Distribution } from "./visual-distribution";
import { CartesianPlot, Waterfall } from "./visual-plots";

export type ChartKind =
  | "bars"
  | "line"
  | "area"
  | "table"
  | "metrics"
  | "donut"
  | "funnel"
  | "heatmap"
  | "scatter"
  | "waterfall"
  | "progress";

type Row = { label: string; value: number };
type Props = {
  kind: ChartKind;
  rows: readonly Row[];
  spanish: boolean;
  unit?: string;
  /** Aligned by index. For scatter this is X, for progress it supplies each goal. */
  comparison?: readonly Row[];
  comparisonUnit?: string;
  seriesLabel?: string;
  comparisonLabel?: string;
};

function DataTable({ rows, primary, secondary, format, formatOther }: ChartData) {
  const paired = rows[0]?.other !== undefined;
  return (
    <table className="w-full table-fixed text-left text-sm tabular-nums wrap-anywhere">
      <thead className="text-xs text-muted-foreground">
        <tr>
          <th className="pb-2 font-medium" scope="col">
            {primary.category}
          </th>
          <th className="pb-2 pl-2 text-right font-medium" scope="col">
            {primary.label}
          </th>
          {paired && (
            <th className="pb-2 pl-2 text-right font-medium" scope="col">
              {secondary}
            </th>
          )}
        </tr>
      </thead>
      <tbody>
        {rows.map(({ label, value, other }) => (
          <tr key={label} className="border-t">
            <th scope="row" className="py-2 font-normal">
              {label}
              {other && other.label !== label && (
                <span className="block text-xs text-muted-foreground">{other.label}</span>
              )}
            </th>
            <td className="py-2 pl-2 text-right font-medium">{format(value)}</td>
            {other && <td className="py-2 pl-2 text-right">{formatOther(other.value)}</td>}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Details({ children, spanish }: { children: ReactNode; spanish: boolean }) {
  return (
    <details className="group">
      <summary className="cursor-pointer rounded-md py-2 text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring group-open:mb-2 max-md:py-3">
        {spanish ? "Ver datos" : "View data"}
      </summary>
      {children}
    </details>
  );
}

export function WidgetChart({
  kind,
  rows,
  spanish,
  unit,
  comparison,
  comparisonUnit = unit,
  seriesLabel,
  comparisonLabel,
}: Props) {
  if (!rows.length) return null;
  if (comparison && rows.length !== comparison.length)
    return (
      <p role="status" className="text-sm">
        {spanish ? "Las series tienen distinta longitud." : "The series have different lengths."}
      </p>
    );
  const number = new Intl.NumberFormat(spanish ? "es-ES" : "en-US", {
    maximumSignificantDigits: 17,
    useGrouping: "always",
  });
  const withUnit = (suffix?: string) => (value: number) =>
    number.format(value) + (suffix ? ` ${suffix}` : "");
  const data: ChartData = {
    rows: rows.map((row, i) => ({ ...row, other: comparison?.[i] })),
    spanish,
    format: withUnit(unit),
    formatOther: withUnit(comparisonUnit),
    primary: {
      category: spanish ? "Concepto" : "Label",
      label: seriesLabel || (spanish ? "Valor" : "Value"),
    },
    secondary: comparisonLabel || (spanish ? "Comparación" : "Comparison"),
  };
  const table = <DataTable {...data} />;
  const negative = rows.some((r) => r.value < 0);
  if (
    kind === "table" ||
    (comparison &&
      kind !== "scatter" &&
      (unit !== comparisonUnit || !["line", "area", "bars", "progress"].includes(kind))) ||
    (negative && ["donut", "funnel", "progress"].includes(kind)) ||
    (kind === "progress" && comparison?.some((r) => r.value <= 0)) ||
    ((kind === "donut" || kind === "funnel") && !rows.some((r) => r.value > 0))
  )
    return table;
  if (kind === "line" || kind === "area" || kind === "scatter") {
    if (rows.length === 1 && kind !== "scatter")
      return comparison ? table : <Distribution {...data} kind="metrics" />;
    return (
      <>
        <CartesianPlot {...data} kind={kind} />
        <Details spanish={spanish}>{table}</Details>
      </>
    );
  }
  if (kind === "waterfall") {
    let total = 0;
    const cumulative = data.rows.map((r) => {
      total = Number((total + r.value).toPrecision(15));
      return { ...r, other: { label: r.label, value: total } };
    });
    return (
      <>
        <Waterfall rows={cumulative} format={data.format} spanish={spanish} />
        <Details spanish={spanish}>
          <DataTable {...data} rows={cumulative} secondary={spanish ? "Acumulado" : "Running total"} />
        </Details>
      </>
    );
  }
  if (kind === "donut") {
    return (
      <>
        <Distribution {...data} kind="donut" />
        <Details spanish={spanish}>{table}</Details>
      </>
    );
  }
  return <Distribution {...data} kind={kind} />;
}
