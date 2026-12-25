"use client";

import { type ChatWidget, type Message, messageRows, readWidget } from "@ocw/contracts";
import { type ReactNode, useContext, useState } from "react";
import { Button } from "@/components/ui/button";
import { inSpanish, language } from "../today/language";
import { WidgetChart } from "./chart";
import { type RequestWidget, requestData } from "./data";
import { WidgetInbox } from "./inbox";

function Frame({
  title,
  source,
  children,
  action,
}: {
  title: string;
  source: string;
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <section
      data-testid="chat-widget"
      aria-label={title}
      className="my-1 w-full min-w-0 max-w-xl rounded-2xl border bg-card p-4 text-card-foreground shadow-xs sm:p-5"
    >
      <div className="mb-4 flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 basis-40 wrap-anywhere">
          <h3 className="text-base leading-snug font-semibold tracking-tight">{title}</h3>
          <p className="mt-1 text-xs text-muted-foreground">{source}</p>
        </div>
        {action}
      </div>
      <div className="space-y-4">{children}</div>
    </section>
  );
}

function Figures({
  widget,
  prompt,
  spanish,
}: {
  widget: Extract<ChatWidget, { source: "message" }>;
  prompt: string;
  spanish: boolean;
}) {
  const [kind, setKind] = useState(widget.view);
  const say = language(spanish);
  const data = messageRows(prompt, widget.points);
  if (!data)
    return (
      <p>
        {say(
          "No pude comprobar las cifras. Escribe cada concepto junto a su valor.",
          "I couldn't match the figures. Put each label next to its value.",
        )}
      </p>
    );
  return (
    <Frame
      title={widget.title}
      source={say("Datos de tu mensaje", "From your message")}
      action={
        <select
          aria-label={say("Visualización", "Chart type")}
          className="min-h-9 rounded-lg border bg-background px-2 text-sm"
          value={kind}
          onChange={(e) => setKind(e.target.value as typeof kind)}
        >
          <option value="bars">{say("Barras", "Bars")}</option>
          <option value="line">{say("Línea", "Line")}</option>
          <option value="metrics">{say("Cifras", "Figures")}</option>
          <option value="table">{say("Tabla", "Table")}</option>
        </select>
      }
    >
      <WidgetChart kind={kind} {...data} spanish={spanish} />
    </Frame>
  );
}

function Requests({
  widget,
  prompt,
  viewer,
  org,
  spanish,
}: {
  widget: RequestWidget;
  prompt: string;
  viewer: string;
  org: string;
  spanish: boolean;
}) {
  const say = language(spanish);
  const [selected, select] = useState<RequestWidget["views"][number]>();
  const views = widget.views.filter((view) => view !== "summary");
  const detail = views.find((v) => v === selected) ?? views[0];
  const names = {
    status: say("Estado", "Status"),
    trend: say("Evolución", "Trend"),
    table: say("Tabla", "Table"),
  };
  const inbox = useContext(WidgetInbox);
  if (!inbox || inbox.scope !== `${org}/${viewer}`)
    return <p>{say("No puedo consultar estos encargos.", "I can't read these requests.")}</p>;
  if (inbox.loading) return <p role="status">{say("Consultando encargos…", "Loading requests…")}</p>;
  if (inbox.more)
    return (
      <Button variant="outline" disabled={inbox.busy} onClick={inbox.load}>
        {say("Cargar más encargos para calcular el total", "Load more requests to calculate totals")}
      </Button>
    );
  const data = requestData(widget, prompt, viewer, inbox.people, inbox.items, inbox.at, spanish);
  if (!data)
    return <p>{say("¿Cuál es el nombre completo de la persona?", "What is the person's full name?")}</p>;
  const { days } = data;
  const period = days
    ? say(`Creados en los últimos ${days} días`, `Created in the last ${days} days`)
    : say("Todo el historial", "All time");
  return (
    <Frame title={data.title} source={`${period} · ${say("Bandeja de OCW", "OCW inbox")}`}>
      {data.count === 0 ? (
        <p className="text-sm">{say("No hay encargos en este periodo.", "No requests in this period.")}</p>
      ) : (
        <>
          {widget.views.includes("summary") && (
            <WidgetChart kind="metrics" rows={data.summary} spanish={spanish} />
          )}
          {views.length > 1 && (
            <div className="inline-flex flex-wrap gap-1 rounded-xl bg-muted p-1">
              {views.map((view) => (
                <button
                  key={view}
                  type="button"
                  aria-pressed={detail === view}
                  className="rounded-lg px-3 py-2 text-sm font-medium text-muted-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-xs"
                  onClick={() => select(view)}
                >
                  {names[view]}
                </button>
              ))}
            </div>
          )}
          {detail && (
            <div>
              {detail === "trend" && (
                <h4 className="mb-3 text-sm font-medium">
                  {days === 7
                    ? say("Creados por día", "Created per day")
                    : say(
                        `Creados cada ${days === 90 ? 15 : 5} días`,
                        `Created per ${days === 90 ? 15 : 5} days`,
                      )}
                </h4>
              )}
              <WidgetChart
                spanish={spanish}
                kind={detail === "status" ? "bars" : detail === "trend" ? "line" : "table"}
                rows={detail === "trend" ? data.trend : data.status}
              />
            </div>
          )}
        </>
      )}
    </Frame>
  );
}

// A widget is eligible only as the entire answer to its owner's adjacent, original prompt.
export function WidgetAnswer({
  question,
  answer,
  viewer,
}: {
  question: Message | undefined;
  answer: Message;
  viewer: string;
}) {
  const prompt = question?.body ?? "";
  const spanish = inSpanish(prompt, /[¿¡áéíóúñ]|\b(?:hazme|grafico|estadisticas)\b/i.test(prompt));
  if (answer.status === "streaming")
    return <p role="status">{spanish ? "Preparando gráfico…" : "Preparing chart…"}</p>;
  const widget = readWidget(answer.body);
  if (
    !question ||
    !widget ||
    question.authorKind !== "user" ||
    question.authorId !== viewer ||
    question.conversationId !== answer.conversationId ||
    question.organizationId !== answer.organizationId ||
    question.seq >= answer.seq ||
    (answer.origin && answer.origin.kind !== "mention") ||
    [question, answer].some(
      (m) =>
        m.deletedAt ||
        m.editedAt ||
        m.threadId ||
        m.hasQuote ||
        m.quote ||
        m.attachments?.length ||
        m.card ||
        !["sent", "completed"].includes(m.status),
    )
  )
    return (
      <p>
        {spanish
          ? "No pude validar el gráfico. Pídeme que lo genere de nuevo."
          : "I couldn't verify the chart. Ask me to regenerate it."}
      </p>
    );
  return widget.source === "message" ? (
    <Figures widget={widget} prompt={prompt} spanish={spanish} />
  ) : (
    <Requests org={answer.organizationId} viewer={viewer} widget={widget} prompt={prompt} spanish={spanish} />
  );
}
