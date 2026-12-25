import { useState } from "react";
import type { ChartData } from "./visual-distribution";

function scale(values: number[], includeZero: boolean) {
  const min = Math.min(...values, includeZero ? 0 : Infinity);
  const max = Math.max(...values, includeZero ? 0 : -Infinity);
  const x = (value: number) => (max === min ? 50 : ((value - min) / (max - min)) * 100);
  const y = (value: number) => 100 - x(value);
  return { min, max, x, y };
}

function Bounds({ axis, format }: { axis: ReturnType<typeof scale>; format: ChartData["format"] }) {
  return (
    <div className={axis.max === axis.min ? "self-center" : "-my-2 flex flex-col justify-between text-right"}>
      <span>{format(axis.max)}</span>
      {axis.max !== axis.min && <span>{format(axis.min)}</span>}
    </div>
  );
}

export function CartesianPlot({
  kind,
  rows,
  format,
  formatOther,
  primary,
  secondary,
  spanish,
}: ChartData & { kind: "line" | "area" | "scatter" }) {
  const scatter = kind === "scatter";
  const paired = !!rows[0]?.other;
  const [cursor, move] = useState(0);
  const current = Math.min(cursor, rows.length - 1);
  const selected = rows[current]!;
  const horizontal = scale(
    rows.map(({ other }, i) => (scatter && other ? other.value : i + 1)),
    false,
  );
  const vertical = scale(
    rows.flatMap(({ value, other }) => (!scatter && other ? [value, other.value] : [value])),
    kind === "area",
  );
  const x = (i: number) => horizontal.x(scatter ? (rows[i]?.other?.value ?? i + 1) : i + 1);
  const { min, max, y } = vertical;
  const chartPath = (second: boolean) =>
    rows.map(({ value, other }, i) => `${x(i)},${y(second && other ? other.value : value)}`).join(" ");
  const line = chartPath(false);
  const first = scatter ? (paired ? formatOther(horizontal.min) : "1") : rows[0]?.label;
  const last = scatter ? (paired ? formatOther(horizontal.max) : String(rows.length)) : rows.at(-1)?.label;
  const reading = `${selected.label} · ${format(selected.value)}${selected.other ? ` / ${formatOther(selected.other.value)}` : ""}`;
  return (
    <div>
      {(paired || scatter) && (
        <div className="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground wrap-anywhere">
          <span>
            {scatter ? (
              "Y · "
            ) : (
              <span
                aria-hidden="true"
                className="mr-1.5 inline-block w-4 border-t-2 border-primary align-middle"
              />
            )}
            {primary.label}
          </span>
          <span>
            {scatter ? (
              "X · "
            ) : (
              <span
                aria-hidden="true"
                className="mr-1.5 inline-block w-4 border-t-2 border-dashed border-muted-foreground align-middle"
              />
            )}
            {paired ? secondary : spanish ? "Posición" : "Position"}
          </span>
        </div>
      )}
      <div className="group/plot grid grid-cols-[fit-content(35%)_minmax(0,1fr)] gap-3 py-2 text-xs text-muted-foreground tabular-nums wrap-anywhere">
        <Bounds axis={vertical} format={format} />
        <div className="relative mr-1 h-28 border-y focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-4 focus-within:ring-offset-card">
          <div
            aria-hidden="true"
            className="absolute inset-x-0 border-t border-dashed"
            style={{ top: `${min < 0 && max > 0 ? y(0) : 50}%` }}
          />
          {!scatter && (
            <svg
              aria-hidden="true"
              className="absolute inset-0 size-full overflow-visible text-primary"
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
            >
              {kind === "area" && (
                <polygon points={`0,${y(0)} ${line} 100,${y(0)}`} fill="currentColor" fillOpacity="0.13" />
              )}
              {paired && (
                <polyline
                  points={chartPath(true)}
                  fill="none"
                  stroke="var(--muted-foreground)"
                  strokeWidth="2"
                  strokeDasharray="5 4"
                  strokeLinejoin="round"
                  vectorEffect="non-scaling-stroke"
                />
              )}
              <polyline
                points={line}
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
              />
            </svg>
          )}
          {(scatter || rows.length <= 24) &&
            rows.map(({ label, value, other }, i) => (
              <span
                aria-hidden="true"
                key={label}
                title={`${label} · ${format(value)}${other ? ` / ${formatOther(other.value)}` : ""}`}
                className={`absolute size-2 -translate-1/2 rounded-full border-2 border-primary ${scatter ? "bg-primary/40" : "bg-card"}`}
                style={{ left: `${x(i)}%`, top: `${y(value)}%` }}
              />
            ))}
          {!scatter && (
            <>
              <input
                type="range"
                min="0"
                max={rows.length - 1}
                value={current}
                aria-label={spanish ? "Explorar valores" : "Explore values"}
                aria-valuetext={reading}
                onChange={(e) => move(e.currentTarget.valueAsNumber)}
                className="absolute inset-0 m-0 size-full cursor-ew-resize opacity-0"
              />
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 hidden group-focus-within/plot:block"
              >
                <span
                  className="absolute inset-y-0 border-l border-primary"
                  style={{ left: `${x(current)}%` }}
                />
                <span
                  className="absolute size-3 -translate-1/2 rounded-full border-2 border-card bg-primary"
                  style={{ left: `${x(current)}%`, top: `${y(selected.value)}%` }}
                />
              </div>
            </>
          )}
        </div>
        {horizontal.min === horizontal.max ? (
          <span className="col-start-2 text-center">{first}</span>
        ) : (
          <div className="col-start-2 flex justify-between gap-3 group-focus-within/plot:hidden">
            <span>{first}</span>
            <span className="text-right">{last}</span>
          </div>
        )}
        {!scatter && (
          <span
            aria-hidden="true"
            className="col-span-full hidden text-center font-medium text-foreground group-focus-within/plot:block"
          >
            {reading}
          </span>
        )}
      </div>
    </div>
  );
}

export function Waterfall({
  rows,
  format,
  spanish,
}: Pick<ChartData, "format" | "spanish"> & { rows: readonly Required<ChartData["rows"][number]>[] }) {
  const total = rows.at(-1)!.other.value;
  const axis = scale(
    rows.map((r) => r.other.value),
    true,
  );
  const { y } = axis;
  return (
    <div>
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2 text-sm tabular-nums wrap-anywhere">
        <span>{spanish ? "Cambio neto" : "Net change"}</span>
        <strong className="font-semibold">{format(total)}</strong>
      </div>
      <div
        aria-hidden="true"
        className="grid grid-cols-[fit-content(35%)_minmax(0,1fr)] gap-3 py-2 text-xs text-muted-foreground tabular-nums wrap-anywhere"
      >
        <Bounds axis={axis} format={format} />
        <div className="relative flex h-32 border-y">
          <div className="absolute inset-x-0 border-t border-foreground/50" style={{ top: `${y(0)}%` }} />
          {[...rows, { label: "Total", value: total }].map(({ label, value }, i) => {
            const last = i === rows.length;
            const from = y(last || i === 0 ? 0 : rows[i - 1]!.other.value);
            const to = y(last ? total : rows[i]!.other.value);
            return (
              <div
                key={last ? "total" : `row-${label}`}
                className="relative flex-1"
                title={`${label} · ${format(value)}`}
              >
                {!last && (
                  <span
                    className="absolute left-1/2 w-full border-t border-dashed border-muted-foreground"
                    style={{ top: `${to}%` }}
                  />
                )}
                <span
                  className={`absolute inset-x-[14%] min-h-px rounded-[2px] ${last ? "bg-primary" : value < 0 ? "bg-destructive" : "bg-success"}`}
                  style={{ top: `${Math.min(from, to)}%`, height: `${Math.abs(to - from)}%` }}
                />
              </div>
            );
          })}
        </div>
        <div className="col-start-2 flex justify-between gap-3">
          <span>{rows[0]!.label}</span>
          <span>Total</span>
        </div>
      </div>
    </div>
  );
}
