import { panelRows, type WidgetBlock, type WidgetLeaf, type WidgetPanel } from "@ocw/contracts";
import { type ReactNode, useContext } from "react";
import { Button } from "@/components/ui/button";
import { language, type Say } from "../today/language";
import { selectStyle, useChoice } from "./controls";
import { projectRequests, type RequestFilter } from "./data";
import { Figure, Scenario } from "./figures";
import { Frame } from "./frame";
import { WidgetInbox } from "./inbox";
import { WorkView } from "./work";

type Steps = Extract<WidgetLeaf, { type: "steps" }>;
function Step({ block, index }: { block: Steps; index: number }) {
  const { label, detail, parent } = block.items[index]!;
  const [checked, toggle] = useChoice<boolean>(`${block.id}/check/${index}/${label}`, false);
  const content = (
    <span className="min-w-0 wrap-anywhere">
      <span className="block font-medium">{label}</span>
      {detail && <span className="mt-0.5 block text-xs text-muted-foreground">{detail}</span>}
    </span>
  );
  if (block.style === "checklist")
    return (
      <li>
        <label className="flex cursor-pointer items-start gap-3 py-2 has-checked:text-muted-foreground has-checked:line-through">
          <input
            type="checkbox"
            className="mt-0.5 size-4 accent-primary"
            checked={checked}
            onChange={(e) => toggle(e.target.checked)}
          />
          {content}
        </label>
      </li>
    );
  let depth = 0;
  for (let p = parent; p !== undefined; p = block.items[p]?.parent) depth++;
  if (block.style === "flow")
    return (
      <li className="flex min-w-0 max-w-full items-center gap-2">
        {index > 0 && (
          <span aria-hidden className="text-muted-foreground">
            →
          </span>
        )}
        <div className="min-w-0 rounded-lg border bg-background px-3 py-2">{content}</div>
      </li>
    );
  return (
    <li
      className="relative ml-2 flex gap-3 border-l py-2 pl-4"
      style={{ marginInlineStart: Math.min(depth, 5) * 14 + 8 }}
    >
      <span className="absolute top-[0.95rem] -left-1 size-2 rounded-full bg-primary ring-4 ring-card" />
      <div className="min-w-0">
        {parent !== undefined && (
          <span className="block text-xs text-muted-foreground">{block.items[parent]?.label} ↳</span>
        )}
        {content}
      </div>
    </li>
  );
}
function Plan({ block, say }: { block: Steps; say: Say }) {
  return (
    <div>
      <p className="mb-2 text-xs text-muted-foreground">
        {block.style === "checklist"
          ? say("Propuesta · Solo en este chat", "Proposal · Local checklist")
          : say("Propuesta", "Proposed steps")}
      </p>
      <ol className={block.style === "flow" ? "flex flex-wrap gap-2 text-sm" : "text-sm"}>
        {block.items.map((step, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: positions are stable step ids within this immutable version.
          <Step key={`${step.label}-${i}`} index={i} block={block} />
        ))}
      </ol>
    </div>
  );
}
function heading(block: WidgetLeaf, say: Say) {
  if (block.title) return block.title;
  if (block.type === "work")
    return {
      list: say("Encargos", "Requests"),
      timeline: say("Cronología", "Timeline"),
      calendar: say("Vencimientos", "Deadlines"),
      gantt: say("Plazos", "Schedule"),
      people: say("Personas", "People"),
      status: say("Estados", "Status"),
      trend: say("Evolución", "Trend"),
      table: say("Tabla", "Table"),
      summary: say("Resumen", "Summary"),
    }[block.view];
  return {
    steps: say("Pasos", "Steps"),
    chart: say("Gráfico", "Chart"),
    stats: say("Cifras", "Figures"),
    scenario: say("Simulación", "Simulation"),
  }[block.type];
}
function Group({
  block,
  say,
  draw,
}: {
  block: Extract<WidgetBlock, { type: "tabs" | "columns" | "section" }>;
  say: Say;
  draw: (leaf: WidgetLeaf, tab?: boolean) => ReactNode;
}) {
  const [selected, select] = useChoice(`${block.id}/tab`, block.items[0]!.id);
  const active = block.items.find((item) => item.id === selected) ?? block.items[0]!;
  return (
    <div className="min-w-0 space-y-3">
      {block.title && <h4 className="text-sm font-semibold wrap-anywhere">{block.title}</h4>}
      {block.type === "tabs" ? (
        <>
          <div className="inline-flex max-w-full flex-wrap gap-1 rounded-xl bg-muted p-1">
            {block.items.map((item) => (
              <button
                key={item.id}
                type="button"
                aria-pressed={item === active}
                className="rounded-lg px-3 py-2 text-sm font-medium wrap-anywhere text-muted-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-xs"
                onClick={() => select(item.id)}
              >
                {heading(item, say)}
              </button>
            ))}
          </div>
          {draw(active, true)}
        </>
      ) : (
        <div
          className={
            block.type === "columns"
              ? "grid grid-cols-[repeat(auto-fit,minmax(min(100%,14rem),1fr))] gap-4"
              : "space-y-4"
          }
        >
          {block.items.map((item) => draw(item))}
        </div>
      )}
    </div>
  );
}
const grouped = (b: WidgetBlock): b is Exclude<WidgetBlock, WidgetLeaf> => "items" in b && b.type !== "steps";
export function Panel({
  widget,
  prompt,
  spanish,
  org,
  viewer,
}: {
  widget: WidgetPanel;
  prompt: string;
  spanish: boolean;
  org: string;
  viewer: string;
}) {
  const say = language(spanish);
  const inbox = useContext(WidgetInbox);
  const leaves = widget.blocks.flatMap((b) => (grouped(b) ? b.items : [b]));
  const onlyWork = leaves.every((b) => b.type === "work");
  const trend = leaves.some((b) => b.type === "work" && b.view === "trend");
  const initial = widget.days ?? (trend ? 30 : 0);
  const [days, period] = useChoice<0 | 7 | 30 | 90>(`days/${initial}/${trend}`, initial);
  const [filter, select] = useChoice<RequestFilter>("filter", "all");
  const series = panelRows(prompt, widget.series);
  if (!series)
    return (
      <p>
        {say("No pude comprobar las cifras con tu mensaje.", "I couldn't match the figures to your message.")}
      </p>
    );
  const work = leaves.some((b) => b.type === "work");
  if (work) {
    if (!inbox || inbox.scope !== `${org}/${viewer}`)
      return <p>{say("No puedo consultar estos encargos.", "I can't read these requests.")}</p>;
    if (inbox.loading) return <p role="status">{say("Consultando encargos…", "Loading requests…")}</p>;
    if (inbox.more)
      return (
        <Button variant="outline" disabled={inbox.busy} onClick={inbox.load}>
          {say("Cargar más encargos para calcular el total", "Load more requests to calculate totals")}
        </Button>
      );
  }
  const data =
    work && inbox
      ? projectRequests(
          {
            source: "requests",
            person: widget.person,
            days: days || undefined,
            views: [trend ? "trend" : "summary"],
          },
          prompt,
          viewer,
          inbox.people,
          inbox.items,
          inbox.at,
          spanish,
          filter,
        )
      : null;
  if (work && !data)
    return <p>{say("¿Cuál es el nombre completo de la persona?", "What is the person's full name?")}</p>;
  const draw = (b: WidgetLeaf, tab = false) => (
    <div className="min-w-0 space-y-2" key={b.id}>
      {!tab && b.type !== "chart" && (b.title || b.type === "work") && (
        <h4 className="text-sm font-medium wrap-anywhere">{heading(b, say)}</h4>
      )}
      {b.type === "work" && data && inbox && (
        <WorkView block={b} data={data} at={inbox.at} spanish={spanish} />
      )}
      {b.type === "steps" && <Plan block={b} say={say} />}
      {b.type === "scenario" && (
        <Scenario
          id={b.id}
          series={series.get(b.series)!}
          other={b.costs ? series.get(b.costs) : undefined}
          spanish={spanish}
        />
      )}
      {(b.type === "chart" || b.type === "stats") && (
        <Figure
          block={b}
          series={series.get(b.series)!}
          other={b.type === "chart" && b.compare ? series.get(b.compare) : undefined}
          spanish={spanish}
        />
      )}
    </div>
  );
  const sources = [
    series.size ? say("Datos de tu mensaje", "From your message") : null,
    !onlyWork && data?.title,
    data ? say("Bandeja de Tandem · Por fecha de creación", "Tandem inbox · By creation date") : null,
  ].filter(Boolean);
  return (
    <Frame
      title={data && onlyWork ? data.title : widget.title}
      source={sources.join(" · ") || say("Propuesta", "Proposal")}
    >
      {data && (
        <div className="flex flex-wrap gap-2">
          <select
            className={selectStyle}
            aria-label={say("Fecha de creación", "Creation date")}
            value={days}
            onChange={(e) => period(Number(e.target.value) as typeof days)}
          >
            {!trend && <option value={0}>{say("Todo el historial", "All time")}</option>}
            {[7, 30, 90].map((n) => (
              <option value={n} key={n}>
                {say(`Últimos ${n} días`, `Last ${n} days`)}
              </option>
            ))}
          </select>
          <select
            className={selectStyle}
            aria-label={say("Estado", "Status")}
            value={filter}
            onChange={(e) => select(e.target.value as RequestFilter)}
          >
            <option value="all">{say("Todos", "All")}</option>
            <option value="open">{say("Abiertos", "Open")}</option>
            <option value="at_risk">{say("En riesgo", "At risk")}</option>
            <option value="verified">{say("Verificados", "Verified")}</option>
          </select>
        </div>
      )}
      {widget.blocks.map((b) =>
        grouped(b) ? <Group key={b.id} block={b} draw={draw} say={say} /> : draw(b),
      )}
    </Frame>
  );
}
