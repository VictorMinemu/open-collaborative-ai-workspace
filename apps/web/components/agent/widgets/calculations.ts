import type { panelRows } from "@ocw/contracts";
export type Series = NonNullable<ReturnType<typeof panelRows>> extends Map<string, infer T> ? T : never;
export function aligned(a: Series, b: Series) {
  return (
    a.rows.length === b.rows.length &&
    a.rows.every((r, i) => r.label.toLowerCase() === b.rows[i]?.label.toLowerCase())
  );
}
export function measures(s: Series) {
  const values = s.rows.map((r) => r.value);
  const count = values.length;
  const first = values[0]!;
  const last = values[count - 1]!;
  const sum = values.reduce((n, v) => n + Math.round(v * 100), 0) / 100;
  return {
    sum,
    count,
    mean: sum / count,
    min: Math.min(...values),
    max: Math.max(...values),
    first,
    last,
    change: Math.round((last - first) * 100) / 100,
  };
}
export function project(s: Series, price: number, volume: number, costs?: Series) {
  if (
    s.unit === "%" ||
    s.rows.some((r) => r.value < 0) ||
    (costs && (!aligned(s, costs) || costs.unit !== s.unit || costs.rows.some((r) => r.value < 0)))
  )
    return null;
  const base = measures(s).sum;
  const total = Math.round((base * (100 + price) * (100 + volume)) / 100) / 100;
  const delta = total - base;
  const profit = costs ? total - measures(costs).sum : null;
  return { base, total, delta, profit, margin: profit !== null && total > 0 ? (profit / total) * 100 : null };
}
