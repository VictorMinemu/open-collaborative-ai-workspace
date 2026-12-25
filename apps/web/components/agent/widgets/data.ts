import {
  agreedDeadline,
  type ChatWidget,
  type CoordinationCase,
  resolveDraftRecipient,
} from "@ocw/contracts";
import { language, plain } from "../today/language";
import { finished } from "../today/model";

export type RequestWidget = Extract<ChatWidget, { source: "requests" }>;
const day = 86_400_000;
const words = (s: string) =>
  plain(s)
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .join(" ");

export function requestData(...args: Parameters<typeof projectRequests>) {
  const result = projectRequests(...args);
  if (!result) return null;
  const { title, days, count, summary, status, trend } = result;
  return { title, days, count, summary, status, trend };
}
export type RequestFilter = "all" | "open" | "verified" | "at_risk";
export type WorkData = NonNullable<ReturnType<typeof projectRequests>>;
export function projectRequests(
  widget: RequestWidget,
  prompt: string,
  viewer: string,
  people: readonly { userId: string; displayName: string }[],
  items: readonly CoordinationCase[],
  now: number,
  spanish: boolean,
  filter: RequestFilter = "all",
) {
  const say = language(spanish);
  const person = widget.person && resolveDraftRecipient(widget.person, people);
  if (
    widget.person &&
    (!person || !words(widget.person) || !` ${words(prompt)} `.includes(` ${words(widget.person)} `))
  )
    return null;
  const days = widget.days ?? (widget.views.includes("trend") ? 30 : undefined);
  const since = days ? now - days * day : -Infinity;
  const unique = new Map<string, CoordinationCase>();
  for (const c of items) {
    if (
      c.kind !== "request" ||
      (person
        ? c.senderId !== viewer || c.recipientId !== person
        : c.senderId !== viewer && c.recipientId !== viewer)
    )
      continue;
    const t = Date.parse(c.createdAt);
    if (!Number.isFinite(t) || t <= since || t > now) continue;
    if ((unique.get(c.id)?.version ?? 0) < c.version) unique.set(c.id, c);
  }
  const cases = [...unique.values()].filter(
    (c) => filter === "all" || (filter === "open" ? !finished(c) : c.state === filter),
  );
  const labels: Record<string, string> = {
    requested: say("Sin aceptar", "Awaiting acceptance"),
    accepted: say("Aceptados", "Accepted"),
    submitted: say("En revisión", "In review"),
    verified: say("Verificados", "Verified"),
    at_risk: say("En riesgo", "At risk"),
    withdrawn: say("Retirados", "Withdrawn"),
    alternative: say("Con alternativa", "Alternative proposed"),
    declined: say("Rechazados", "Declined"),
  };
  const status = Object.entries(labels)
    .map(([state, label]) => ({ label, value: cases.filter((c) => c.state === state).length }))
    .filter((r) => r.value);
  const summary = [
    { label: say("Total", "Total"), value: cases.length },
    { label: say("Abiertos", "Open"), value: cases.filter((c) => !finished(c)).length },
    { label: say("Verificados", "Verified"), value: cases.filter((c) => c.state === "verified").length },
  ];
  const buckets = days === 7 ? 7 : 6;
  const format = new Intl.DateTimeFormat(spanish ? "es-ES" : "en-US", { day: "numeric", month: "short" });
  const trend =
    days && widget.views.includes("trend")
      ? Array.from({ length: buckets }, (_, i) => {
          const interval = (days * day) / buckets;
          const end = since + (i + 1) * interval;
          return {
            label: format.format(end),
            value: cases.filter(
              (c) => Date.parse(c.createdAt) > end - interval && Date.parse(c.createdAt) <= end,
            ).length,
          };
        })
      : [];
  const byId = new Map(people.map((p) => [p.userId, p.displayName]));
  const counts = new Map<string, number>();
  const singular: Record<string, string> = {
    accepted: say("Aceptado", "Accepted"),
    verified: say("Verificado", "Verified"),
    withdrawn: say("Retirado", "Withdrawn"),
    declined: say("Rechazado", "Declined"),
  };
  const schedule = cases.map((c) => {
    const id = c.senderId === viewer ? c.recipientId : c.senderId;
    const name = byId.get(id) ?? say("Sin identificar", "Unknown");
    counts.set(id, (counts.get(id) ?? 0) + 1);
    const due = agreedDeadline(c.events, c.dueAt);
    return {
      id: c.id,
      label: c.subject,
      person: name,
      state: singular[c.state] ?? labels[c.state] ?? c.state,
      start: Date.parse(c.createdAt),
      due: due ? Date.parse(due) : null,
    };
  });
  const partners = [...counts]
    .map(([id, value]) => ({ label: byId.get(id) ?? say("Sin identificar", "Unknown"), value }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const name = people.find((p) => p.userId === person)?.displayName;
  return {
    schedule,
    people: partners,
    title: name
      ? say(`Tus encargos a ${name}`, `Your requests to ${name}`)
      : say("Tus encargos enviados y recibidos", "Your sent and received requests"),
    days,
    count: cases.length,
    summary,
    status,
    trend,
  };
}
