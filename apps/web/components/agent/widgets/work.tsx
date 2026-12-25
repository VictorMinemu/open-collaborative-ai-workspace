import type { WidgetLeaf } from "@ocw/contracts";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useState } from "react";
import { language } from "../today/language";
import { WidgetChart } from "./chart";
import type { WorkData } from "./data";

type Work = Extract<WidgetLeaf, { type: "work" }>;
type Props = { data: WorkData; spanish: boolean; block: Work };
type Entry = WorkData["schedule"][number];
const time = (entry: Entry) => entry.due ?? Infinity;
const date = (
  spanish: boolean,
  options: Intl.DateTimeFormatOptions = { day: "numeric", month: "short", year: "numeric" },
) => new Intl.DateTimeFormat(spanish ? "es-ES" : "en-US", options).format;

function Agenda({ entries, spanish, view }: { entries: Entry[]; spanish: boolean; view: Work["view"] }) {
  const [limit, setLimit] = useState(6);
  const say = language(spanish);
  const fmt = date(spanish);
  const start = entries.reduce((n, row) => Math.min(n, row.start), Infinity);
  const end = entries.reduce((n, row) => Math.max(n, row.due ?? row.start), start + 1);
  return (
    <div>
      {view === "gantt" && entries.length > 0 && (
        <div className="flex justify-between gap-1 text-xs text-muted-foreground">
          <span>{fmt(start)}</span>
          <span>{fmt(end)}</span>
        </div>
      )}
      <ol className={view === "timeline" ? "ml-1 border-l pl-4" : "divide-y"}>
        {entries.slice(0, limit).map((row) => (
          <li key={row.id} className="relative space-y-1 py-2 text-sm">
            {view === "timeline" && (
              <span className="absolute top-4 -left-[1.3rem] size-2 rounded-full bg-primary" />
            )}
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-xs text-muted-foreground">
              <span>
                {row.person} · {row.state}
              </span>
              <span>
                {view === "calendar" ? "" : `${fmt(row.start)} → `}
                {row.due ? fmt(row.due) : say("Sin plazo", "No deadline")}
              </span>
            </div>
            <p className="wrap-anywhere">{row.label}</p>
            {view === "gantt" && row.due !== null && row.due >= row.start && (
              <div className="h-2 overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full min-w-1 rounded-full bg-primary"
                  style={{
                    marginLeft: `${(100 * (row.start - start)) / (end - start)}%`,
                    width: `${(100 * (row.due - row.start)) / (end - start)}%`,
                  }}
                />
              </div>
            )}
          </li>
        ))}
      </ol>
      {entries.length > limit && (
        <button type="button" className="py-2 text-sm underline" onClick={() => setLimit((n) => n + 6)}>
          {say("Ver más", "Show more")}
        </button>
      )}
    </div>
  );
}

function Calendar({ entries, spanish, at }: { entries: Entry[]; spanish: boolean; at: number }) {
  const say = language(spanish);
  const [offset, move] = useState(0);
  const [selected, pick] = useState<number | null>(null);
  const today = new Date(at);
  const first = new Date(today.getFullYear(), today.getMonth() + offset, 1);
  const month = first.getMonth();
  const days = new Date(first.getFullYear(), month + 1, 0).getDate();
  const label = date(spanish, { month: "long", year: "numeric" })(first);
  const byDay = new Map<number, Entry[]>();
  const undated: Entry[] = [];
  const dated: Entry[] = [];
  for (const entry of entries) {
    if (entry.due === null) {
      undated.push(entry);
      continue;
    }
    const due = new Date(entry.due);
    if (due.getFullYear() !== first.getFullYear() || due.getMonth() !== month) continue;
    dated.push(entry);
    const day = due.getDate();
    if (!byDay.has(day)) byDay.set(day, []);
    byDay.get(day)?.push(entry);
  }
  const nav = (delta: number) => (
    <button
      className="rounded-md p-2 hover:bg-muted"
      type="button"
      aria-label={delta < 0 ? say("Mes anterior", "Previous month") : say("Mes siguiente", "Next month")}
      onClick={() => {
        move(offset + delta);
        pick(null);
      }}
    >
      {delta < 0 ? <ChevronLeft size={16} /> : <ChevronRight size={16} />}
    </button>
  );
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between text-sm font-medium">
        {nav(-1)}
        <span className="first-letter:uppercase">{label}</span>
        {nav(1)}
      </div>
      <div className="grid grid-cols-7 gap-1 text-center text-xs">
        {Array.from({ length: 7 }, (_, i) => new Date(2024, 0, i + 1)).map((d) => (
          <span key={d.getDay()} className="pb-1 text-muted-foreground">
            {date(spanish, { weekday: "short" })(d)}
          </span>
        ))}
        {Array.from({ length: days }, (_, i) => i + 1).map((day) => {
          const count = byDay.get(day)?.length ?? 0;
          return (
            <button
              type="button"
              key={day}
              style={day === 1 ? { gridColumnStart: ((first.getDay() + 6) % 7) + 1 } : undefined}
              className="min-h-9 rounded-lg bg-primary/10 font-semibold aria-pressed:bg-primary aria-pressed:text-primary-foreground disabled:bg-transparent disabled:font-normal disabled:text-muted-foreground"
              disabled={!count}
              aria-label={`${day} ${label} · ${count}`}
              aria-pressed={selected === day}
              onClick={() => pick(selected === day ? null : day)}
            >
              {day}
              {count > 0 && <span className="mx-auto mt-0.5 block size-1 rounded-full bg-current" />}
            </button>
          );
        })}
      </div>
      {!dated.length && (
        <p className="py-1 text-xs text-muted-foreground">
          {say("Sin vencimientos este mes.", "No deadlines this month.")}
        </p>
      )}
      <Agenda entries={selected ? (byDay.get(selected) ?? dated) : dated} view="calendar" spanish={spanish} />
      {undated.length > 0 && (
        <details>
          <summary className="cursor-pointer text-sm">
            {say("Sin plazo", "No deadline")} · {undated.length}
          </summary>
          <Agenda entries={undated} view="calendar" spanish={spanish} />
        </details>
      )}
    </div>
  );
}

export function WorkView({ block, data, spanish, at }: Props & { at: number }) {
  const say = language(spanish);
  if (!data.count)
    return <p className="text-sm">{say("Sin encargos con estos filtros.", "No matching requests.")}</p>;
  const { view, kind } = block;
  if (view === "calendar")
    return (
      <Calendar at={at} spanish={spanish} entries={[...data.schedule].sort((a, b) => time(a) - time(b))} />
    );
  if (view === "timeline" || view === "gantt" || view === "list")
    return (
      <Agenda
        spanish={spanish}
        view={view}
        entries={[...data.schedule].sort((a, b) => (view === "list" ? time(a) - time(b) : a.start - b.start))}
      />
    );
  const rows = view === "table" ? data.status : data[view];
  const type =
    view === "table"
      ? "table"
      : view === "summary"
        ? "metrics"
        : (kind ?? (view === "trend" ? "line" : "bars"));
  return (
    <div className="space-y-2">
      {view === "trend" && (
        <p className="text-xs text-muted-foreground">
          {data.days === 7
            ? say("Creados por día", "Created per day")
            : say(
                `Creados cada ${data.days === 90 ? 15 : 5} días`,
                `Created per ${data.days === 90 ? 15 : 5} days`,
              )}
        </p>
      )}
      <WidgetChart rows={rows} kind={type} spanish={spanish} />
    </div>
  );
}
