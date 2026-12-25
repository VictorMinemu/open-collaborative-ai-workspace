type Row = { label: string; value: number };
type Props = {
  kind: "bars" | "line" | "table" | "metrics";
  rows: readonly Row[];
  spanish: boolean;
  unit?: string;
};

export function WidgetChart({ kind, rows, spanish, unit }: Props) {
  if (!rows.length) return null;
  const number = new Intl.NumberFormat(spanish ? "es-ES" : "en-US", {
    maximumSignificantDigits: 17,
    useGrouping: "always",
  });
  const format = (value: number) => number.format(value) + (unit ? ` ${unit}` : "");
  if (kind === "metrics" || (kind === "line" && rows.length === 1))
    return (
      <dl className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,5.25rem),1fr))] gap-x-4 gap-y-3 wrap-anywhere">
        {rows.map(({ label, value }) => (
          <div key={label} className="min-w-0">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="mt-1 text-xl font-semibold tracking-tight tabular-nums">{format(value)}</dd>
          </div>
        ))}
      </dl>
    );

  const values = rows.map((r) => r.value);
  if (kind === "bars") {
    const low = Math.min(0, ...values);
    const span = Math.max(0, ...values) - low || 1;
    const zero = (-low / span) * 100;
    return (
      <dl className="space-y-3 text-sm wrap-anywhere">
        {rows.map(({ label, value }) => (
          <div key={label} className="grid grid-cols-[minmax(0,1fr)_fit-content(55%)] gap-x-3 gap-y-1.5">
            <dt>{label}</dt>
            <dd className="text-right font-medium tabular-nums">{format(value)}</dd>
            <dd aria-hidden="true" className="relative col-span-2 h-2 overflow-hidden rounded-sm bg-muted">
              <div
                className="absolute inset-y-0 rounded-sm bg-primary"
                style={{
                  left: `${value < 0 ? ((value - low) / span) * 100 : zero}%`,
                  width: `${(Math.abs(value) / span) * 100}%`,
                }}
              />
              {zero > 0 && zero < 100 && (
                <div className="absolute inset-y-0 w-px bg-foreground/50" style={{ left: `${zero}%` }} />
              )}
            </dd>
          </div>
        ))}
      </dl>
    );
  }

  const table = (
    <table className="w-full table-fixed text-left text-sm tabular-nums wrap-anywhere">
      <thead className="text-xs text-muted-foreground">
        <tr>
          <th className="pb-2 font-medium" scope="col">
            {spanish ? "Concepto" : "Label"}
          </th>
          <th className="pb-2 text-right font-medium" scope="col">
            {spanish ? "Valor" : "Value"}
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map(({ label, value }) => (
          <tr key={label} className="border-t">
            <th scope="row" className="py-2 pr-3 font-normal">
              {label}
            </th>
            <td className="py-2 text-right font-medium">{format(value)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
  if (kind === "table") return table;

  const high = Math.max(...values);
  const low = Math.min(...values);
  const y = (value: number) => (high === low ? 50 : ((high - value) / (high - low)) * 100);
  const points = rows.map((row, i) => ({ ...row, x: (i / (rows.length - 1)) * 100, y: y(row.value) }));
  return (
    <div>
      <div
        aria-hidden="true"
        className="grid grid-cols-[fit-content(35%)_1fr] gap-3 py-2 text-xs text-muted-foreground tabular-nums wrap-anywhere"
      >
        <div className={high === low ? "self-center" : "-my-2 flex flex-col justify-between text-right"}>
          <span>{format(high)}</span>
          {high !== low && <span>{format(low)}</span>}
        </div>
        <div className="relative mr-1 h-28 border-y">
          <div
            className="absolute inset-x-0 border-t border-dashed"
            style={{ top: `${low < 0 && high > 0 ? y(0) : 50}%` }}
          />
          <svg
            aria-hidden="true"
            className="absolute inset-0 size-full overflow-visible text-primary"
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
          >
            <polyline
              points={points.map((p) => `${p.x},${p.y}`).join(" ")}
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinejoin="round"
              vectorEffect="non-scaling-stroke"
            />
          </svg>
          {points.map((p) => (
            <span
              key={p.label}
              title={`${p.label} · ${format(p.value)}`}
              className="absolute size-2 -translate-1/2 rounded-full border-2 border-primary bg-card"
              style={{ left: `${p.x}%`, top: `${p.y}%` }}
            />
          ))}
        </div>
        <div className="col-start-2 flex justify-between gap-3">
          <span>{rows[0]?.label}</span>
          <span className="text-right">{rows.at(-1)?.label}</span>
        </div>
      </div>
      <details className="group">
        <summary className="cursor-pointer py-2 text-xs font-medium text-muted-foreground hover:text-foreground group-open:mb-2">
          {spanish ? "Ver datos" : "View data"}
        </summary>
        {table}
      </details>
    </div>
  );
}
