import { Fragment } from "react";

type Point = { label: string; value: number };
export type ChartData = {
  rows: readonly (Point & { other?: Point })[];
  primary: { label: string; category: string };
  secondary: string;
  format: (value: number) => string;
  formatOther: (value: number) => string;
  spanish: boolean;
};

const colors = [
  "var(--primary)",
  "var(--success)",
  "var(--warning)",
  "var(--muted-foreground)",
  "var(--destructive)",
  "var(--border)",
];

function Donut({ rows, format, spanish }: ChartData) {
  const sorted = rows.filter((r) => r.value > 0).sort((a, b) => b.value - a.value);
  const sum = (items: readonly Point[]) => items.reduce((total, item) => total + item.value, 0);
  const total = sum(sorted);
  const groups =
    sorted.length > colors.length
      ? [
          ...sorted.slice(0, 5),
          { label: `${spanish ? "Otros" : "Other"} (${sorted.length - 5})`, value: sum(sorted.slice(5)) },
        ]
      : sorted;
  let offset = 0;
  const slices = groups.map(({ label, value }, index) => {
    const share = (value / total) * 100;
    const slice = { label, value, start: offset, share, color: colors[index] };
    offset += share;
    return slice;
  });
  return (
    <div className="flex flex-wrap items-center justify-center gap-5">
      <div className="relative size-36 shrink-0">
        <svg className="size-full -rotate-90" aria-hidden="true" viewBox="0 0 100 100">
          {slices.map(({ label, start, color, share }) => (
            <circle
              key={color}
              cx="50"
              cy="50"
              r="41"
              fill="none"
              stroke={color}
              strokeWidth="14"
              pathLength="100"
              strokeDasharray={`${share} 100`}
              strokeDashoffset={-start}
            >
              <title>{label}</title>
            </circle>
          ))}
        </svg>
        <div className="absolute inset-6 flex flex-col items-center justify-center text-center text-xs wrap-anywhere">
          <span className="text-muted-foreground">Total</span>
          <strong className="mt-0.5 max-w-full leading-tight font-semibold tabular-nums">
            {format(Number(total.toPrecision(15)))}
          </strong>
        </div>
      </div>
      <dl className="grid min-w-0 flex-1 basis-44 grid-cols-[1fr_fit-content(50%)] items-baseline gap-x-3 gap-y-2 text-sm wrap-anywhere">
        {slices.map(({ label, color, value }) => (
          <Fragment key={color}>
            <dt className="flex min-w-0 items-baseline gap-2">
              <span
                className="size-2.5 shrink-0 rounded-full"
                style={{ backgroundColor: color }}
                aria-hidden="true"
              />
              {label}
            </dt>
            <dd className="text-right font-medium tabular-nums">{format(Number(value.toPrecision(15)))}</dd>
          </Fragment>
        ))}
      </dl>
    </div>
  );
}

type Kind = "bars" | "funnel" | "metrics" | "heatmap" | "progress" | "donut";

export function Distribution({ kind, ...data }: ChartData & { kind: Kind }) {
  const { rows, spanish, primary, secondary, format, formatOther } = data;
  if (kind === "donut") return <Donut {...data} />;
  const values = rows.flatMap(({ value, other }) => (other ? [value, other.value] : [value]));
  const low = Math.min(0, ...values);
  const high = Math.max(0, ...values);
  const span = high - low || 1;
  const zero = (-low / span) * 100;
  const tile = kind === "metrics" || kind === "heatmap";
  const paired = kind === "bars" && rows[0]?.other;
  const render = (items: ChartData["rows"]) => (
    <dl
      className={
        tile
          ? "grid grid-cols-[repeat(auto-fit,minmax(min(100%,5.25rem),1fr))] gap-2 wrap-anywhere"
          : "space-y-3 text-sm wrap-anywhere"
      }
    >
      {items.map(({ label, value, other }) => {
        if (kind === "metrics")
          return (
            <div key={label} className="min-w-0">
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="mt-1 text-xl font-semibold tracking-tight tabular-nums">{format(value)}</dd>
            </div>
          );
        if (kind === "heatmap")
          return (
            <div key={label} className="relative isolate min-w-0 overflow-hidden rounded-lg border p-2">
              <dt className="text-xs">
                <span
                  aria-hidden="true"
                  className={`absolute inset-0 -z-10 ${value < 0 ? "bg-destructive" : "bg-primary"}`}
                  style={{ opacity: (Math.abs(value) / (Math.max(-low, high) || 1)) * 0.24 }}
                />
                {label}
              </dt>
              <dd className="mt-1 text-sm font-semibold tabular-nums">{format(value)}</dd>
            </div>
          );
        const goal = other?.value ?? 100;
        const percent = (value / goal) * 100;
        const bar = (n: number, second = false) => {
          const funnel = kind === "funnel";
          const width = kind === "progress" ? Math.min(percent, 100) : (Math.abs(n) / span) * 100;
          return (
            <dd
              aria-hidden="true"
              className={`relative col-span-2 overflow-hidden rounded-sm bg-muted ${funnel ? "h-5" : "h-2"}`}
            >
              <div
                className={`absolute inset-y-0 rounded-sm ${second ? "bg-muted-foreground" : "bg-primary"}`}
                style={{
                  left: `${funnel ? (100 - width) / 2 : n < 0 ? ((n - low) / span) * 100 : zero}%`,
                  width: `${width}%`,
                }}
              />
              {zero > 0 && zero < 100 && (
                <div className="absolute inset-y-0 w-px bg-foreground/50" style={{ left: `${zero}%` }} />
              )}
            </dd>
          );
        };
        return (
          <div key={label} className="grid grid-cols-[minmax(0,1fr)_fit-content(55%)] gap-x-3 gap-y-1.5">
            <dt>
              {label}
              {paired && other && other.label !== label && (
                <span className="block text-xs text-muted-foreground">{other.label}</span>
              )}
            </dt>
            <dd className="text-right font-medium tabular-nums">
              {format(value)}
              {(other || kind === "progress") && (
                <span className="text-muted-foreground">
                  <span className="sr-only">
                    {" "}
                    {kind === "progress" ? (spanish ? "Objetivo" : "Goal") : secondary}
                  </span>{" "}
                  / {formatOther(goal)}
                  {kind === "progress" && other && ` (${Math.round(percent)}%)`}
                </span>
              )}
            </dd>
            {bar(value)}
            {paired && other && bar(other.value, true)}
          </div>
        );
      })}
    </dl>
  );
  const max = kind === "heatmap" ? 48 : 8;
  return (
    <div>
      {paired && (
        <div className="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground wrap-anywhere">
          <span>
            <span aria-hidden="true" className="mr-1.5 inline-block h-2 w-3 rounded-sm bg-primary" />
            {primary.label}
          </span>
          <span>
            <span aria-hidden="true" className="mr-1.5 inline-block h-2 w-3 rounded-sm bg-muted-foreground" />
            {secondary}
          </span>
        </div>
      )}
      {render(rows.slice(0, max))}
      {rows.length > max && (
        <details className="mt-3">
          <summary className="cursor-pointer rounded-md py-2 text-xs font-medium text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-md:py-3">
            {spanish ? `Ver ${rows.length - max} más` : `Show ${rows.length - max} more`}
          </summary>
          {render(rows.slice(max))}
        </details>
      )}
    </div>
  );
}
