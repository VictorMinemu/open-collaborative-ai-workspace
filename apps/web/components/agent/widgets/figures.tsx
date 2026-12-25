import type { WidgetLeaf } from "@ocw/contracts";
import { language } from "../today/language";
import { aligned, measures, project, type Series } from "./calculations";
import { WidgetChart } from "./chart";
import { PlotChoice, useChoice } from "./controls";

function Values({ items, spanish }: { items: [string, number, string][]; spanish: boolean }) {
  const locale = spanish ? "es-ES" : "en-US";
  const money = new Intl.NumberFormat(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
    useGrouping: "always",
  });
  const num = new Intl.NumberFormat(locale, {
    maximumFractionDigits: 2,
    useGrouping: "always",
  });
  return (
    <dl className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,7rem),1fr))] gap-2">
      {items.map(([name, value, unit]) => (
        <div className="min-w-0 rounded-xl bg-muted/60 px-3 py-2.5" key={name}>
          <dt className="text-xs text-muted-foreground">{name}</dt>
          <dd className="mt-1 text-lg font-semibold tracking-tight tabular-nums wrap-anywhere">
            {(unit && unit !== "%" ? money : num).format(value)}
            {unit ? ` ${unit}` : ""}
          </dd>
        </div>
      ))}
    </dl>
  );
}

type Props = { series: Series; other?: Series | undefined; spanish: boolean };
export function Figure({
  block,
  series,
  other,
  spanish,
}: Props & { block: Extract<WidgetLeaf, { type: "chart" | "stats" }> }) {
  const say = language(spanish);
  const original = block.type === "chart" ? block.kind : "metrics";
  const [kind, setKind] = useChoice(`${block.id}/chart/${original}`, original);
  if (block.type === "stats") {
    const labels = {
      sum: "Total",
      mean: say("Media", "Average"),
      first: say("Inicial", "First"),
      last: say("Último", "Last"),
      min: say("Mínimo", "Minimum"),
      max: say("Máximo", "Maximum"),
      count: say("Valores", "Count"),
      change: say("Variación", "Change"),
    };
    const stats = measures(series);
    return (
      <Values
        spanish={spanish}
        items={block.metrics.map((m) => [labels[m], stats[m], m === "count" ? "" : series.unit])}
      />
    );
  }
  if (other && !aligned(series, other))
    return <p>{say("Las etiquetas de las series no coinciden.", "The series labels do not match.")}</p>;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-medium wrap-anywhere">{block.title ?? series.name}</h4>
        <PlotChoice kind={kind} change={setKind} paired={!!other} spanish={spanish} />
      </div>
      <WidgetChart
        kind={kind}
        rows={series.rows}
        unit={series.unit}
        seriesLabel={series.name}
        spanish={spanish}
        {...(other
          ? { comparison: other.rows, comparisonUnit: other.unit, comparisonLabel: other.name }
          : {})}
      />
    </div>
  );
}
export function Scenario({ id, series, other, spanish }: Props & { id: string }) {
  const say = language(spanish);
  const [price, setPrice] = useChoice<number>(`${id}/price`, 0);
  const [volume, setVolume] = useChoice<number>(`${id}/volume`, 0);
  const data = project(series, price, volume, other);
  if (!data)
    return (
      <p>
        {say(
          "Usa ingresos y costes positivos con las mismas fechas y unidades.",
          "Use nonnegative revenue and costs with matching dates and units.",
        )}
      </p>
    );
  const format = new Intl.NumberFormat(spanish ? "es-ES" : "en-US", {
    maximumFractionDigits: 2,
    useGrouping: "always",
  });
  const slider = (label: string, value: number, set: (value: number) => void) => (
    <label className="block min-w-0">
      <span className="flex items-center justify-between gap-1 text-sm">
        {label}
        <span className="font-medium tabular-nums">
          {value > 0 ? "+" : ""}
          {value}%
        </span>
      </span>
      <input
        type="range"
        min="-100"
        max="100"
        step="1"
        aria-label={label}
        value={value}
        onChange={(e) => set(e.target.valueAsNumber)}
        style={{
          background: `linear-gradient(to right,var(--primary) ${(100 + value) / 2}%,var(--muted) ${(100 + value) / 2}%)`,
        }}
        className="my-3 block h-1.5 w-full cursor-pointer appearance-none rounded-full focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring [&::-webkit-slider-thumb]:size-4 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:border-2 [&::-webkit-slider-thumb]:border-primary [&::-webkit-slider-thumb]:bg-card [&::-webkit-slider-thumb]:shadow-sm"
      />
    </label>
  );
  const items: [string, number, string][] = [
    [say("Ingresos", "Revenue"), data.total, series.unit],
    [say("Diferencia", "Difference"), data.delta, series.unit],
  ];
  if (data.profit !== null) items.push([say("Resultado", "Profit"), data.profit, series.unit]);
  if (data.margin !== null) items.push([say("Margen", "Margin"), data.margin, "%"]);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          {say("Base", "Baseline")} {format.format(data.base)} {series.unit}
          {other
            ? ` · ${say("Costes fijos", "Fixed costs")} ${format.format(measures(other).sum)} ${other.unit}`
            : ""}
        </span>
        <button
          type="button"
          className="min-h-8 px-1 underline-offset-4 hover:underline disabled:opacity-50"
          disabled={!price && !volume}
          onClick={() => {
            setPrice(0);
            setVolume(0);
          }}
        >
          {say("Restablecer", "Reset")}
        </button>
      </div>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))] gap-x-6">
        {slider(say("Precio", "Price"), price, setPrice)}
        {slider(say("Volumen", "Volume"), volume, setVolume)}
      </div>
      <div aria-live="polite">
        <Values items={items} spanish={spanish} />
      </div>
    </div>
  );
}
