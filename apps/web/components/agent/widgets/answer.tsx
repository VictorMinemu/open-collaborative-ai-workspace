"use client";

import { type ChatWidget, type Message, messageRows } from "@ocw/contracts";
import { useContext, useState } from "react";
import { Button } from "@/components/ui/button";
import { inSpanish, language } from "../today/language";
import { WidgetChart } from "./chart";
import { PanelKey, PlotChoice } from "./controls";
import { type RequestWidget, requestData } from "./data";

import { Frame } from "./frame";
import { resolveAnswer } from "./history";
import { WidgetInbox } from "./inbox";
import { MailDrafts } from "./mail";
import { Panel } from "./panel";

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
      action={<PlotChoice kind={kind} change={setKind} spanish={spanish} />}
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
    <Frame title={data.title} source={`${period} · ${say("Bandeja de Tandem", "Tandem inbox")}`}>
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
  history,
  answer,
  viewer,
}: {
  question: Message | undefined;
  history?: readonly Message[];
  answer: Message;
  viewer: string;
}) {
  const resolved = resolveAnswer(history ?? (question ? [question] : []), answer, viewer);
  const prompt = resolved?.prompt ?? question?.body ?? "";
  const spanish = inSpanish(prompt, /[¿¡áéíóúñ]|\b(?:hazme|grafico|estadisticas)\b/i.test(prompt));
  if (answer.status === "streaming")
    return <p role="status">{spanish ? "Preparando respuesta…" : "Preparing reply…"}</p>;
  if (!resolved)
    return (
      <p>
        {spanish
          ? "No pude validar esta respuesta. Pídeme que la genere de nuevo."
          : "I couldn't verify this reply. Ask me to regenerate it."}
      </p>
    );
  const { widget } = resolved;
  if (widget.source === "panel")
    return (
      <PanelKey.Provider
        value={[answer.organizationId, answer.conversationId, viewer, resolved.key].join("/")}
      >
        <Panel
          widget={widget}
          prompt={prompt}
          spanish={spanish}
          org={answer.organizationId}
          viewer={viewer}
        />
      </PanelKey.Provider>
    );
  if (widget.source === "mail")
    return (
      <Frame
        title={spanish ? "Borrador de correo" : "Email draft"}
        source={spanish ? "Edita aquí y envía desde tu correo" : "Edit here and send from your mail client"}
      >
        <MailDrafts widget={widget} prompt={prompt} spanish={spanish} />
      </Frame>
    );
  return widget.source === "message" ? (
    <Figures widget={widget} prompt={prompt} spanish={spanish} />
  ) : (
    <Requests org={answer.organizationId} viewer={viewer} widget={widget} prompt={prompt} spanish={spanish} />
  );
}
