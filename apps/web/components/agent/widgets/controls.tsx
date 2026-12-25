import { WidgetPlot } from "@ocw/contracts";
import { createContext, useContext, useState } from "react";
import { language } from "../today/language";
import type { ChartKind } from "./chart";

// Session-local choices survive compatible updates. No values enter a prompt or browser storage.
type Value = string | number | boolean;
export const WidgetChoices = createContext<Map<string, Value> | null>(null);
export const PanelKey = createContext("");
export function useChoice<T extends Value>(key: string, initial: T) {
  const choices = useContext(WidgetChoices);
  const id = `${useContext(PanelKey)}/${key}`;
  const [value, set] = useState<T>(() => (choices?.get(id) as T | undefined) ?? initial);
  return [
    value,
    (next: T) => {
      choices?.set(id, next);
      set(next);
    },
  ] as const;
}

export const selectStyle = "min-h-9 max-w-full rounded-lg border bg-background px-2 text-sm";
export function PlotChoice({
  kind,
  change,
  spanish,
  paired = false,
}: {
  kind: ChartKind;
  change: (kind: ChartKind) => void;
  spanish: boolean;
  paired?: boolean;
}) {
  const say = language(spanish);
  const names = {
    bars: say("Barras", "Bars"),
    line: say("Línea", "Line"),
    metrics: say("Cifras", "Figures"),
    table: say("Tabla", "Table"),
    area: say("Área", "Area"),
    scatter: say("Dispersión", "Scatter"),
    donut: say("Anillo", "Donut"),
    funnel: say("Embudo", "Funnel"),
    heatmap: say("Mapa de calor", "Heatmap"),
    waterfall: say("Cascada", "Waterfall"),
    progress: say("Progreso", "Progress"),
  };
  return (
    <select
      aria-label={say("Visualización", "Chart type")}
      className={selectStyle}
      value={kind}
      onChange={(e) => change(WidgetPlot.parse(e.target.value))}
    >
      {WidgetPlot.options
        .filter(
          (k) =>
            !paired || k === kind || ["line", "bars", "area", "scatter", "progress", "table"].includes(k),
        )
        .map((k) => (
          <option key={k} value={k}>
            {names[k]}
          </option>
        ))}
    </select>
  );
}
