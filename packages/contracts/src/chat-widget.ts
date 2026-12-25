import { z } from "zod";
import { hasChatSecret } from "./chat-secret";
import { WidgetMail, WidgetPanel, WidgetPlot, WidgetUpdate } from "./widget-panel";

const label = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .refine((s) => !/[<>\p{Cc}\p{Cf}]/u.test(s) && !hasChatSecret(s));
export const ChatWidget = z.discriminatedUnion("source", [
  WidgetMail,
  WidgetPanel,
  WidgetUpdate,
  z.strictObject({
    source: z.literal("requests"),
    person: label.optional(),
    days: z.union([z.literal(7), z.literal(30), z.literal(90)]).optional(),
    views: z
      .array(z.enum(["summary", "status", "trend", "table"]))
      .min(1)
      .max(3)
      .refine((views) => new Set(views).size === views.length),
  }),
  z.strictObject({
    source: z.literal("message"),
    title: label,
    view: WidgetPlot,
    points: z.array(label).min(1).max(48),
  }),
]);
export type ChatWidget = z.infer<typeof ChatWidget>;

export function readWidget(body: string): ChatWidget | null {
  if (body.length > 16384) return null;
  const match = /^\x60{3}ocw-widget[ \t]*\r?\n([\s\S]+)\r?\n\x60{3}$/u.exec(body.trim());
  if (!match) return null;
  try {
    return ChatWidget.safeParse(JSON.parse(match[1]!)).data ?? null;
  } catch {
    return null;
  }
}

// Points identify literal spans. Never treat a model-supplied number as a data source.
export function messageRows(prompt: string, points: readonly string[]) {
  const rows: { label: string; value: number }[] = [];
  let unit: string | undefined;
  let cursor = 0;
  for (const point of points) {
    const parts =
      /^([\p{L}\p{N}][\p{L}\p{M}\p{N} ._/-]{0,47}?)(?:\s*[:=]\s*|\s+)(-?\d{1,12}(?:[.,]\d{1,2})?)\s*([%€$£])?$/u.exec(
        point,
      );
    if (!parts) return null;
    const key = parts[1]!.trim();
    const suffix = parts[3] ?? "";
    if (unit !== undefined && suffix !== unit) return null;
    unit = suffix;
    const index = prompt.indexOf(point);
    if (
      index < cursor ||
      /[\p{L}\p{N}._-]/u.test(prompt[index - 1] ?? "") ||
      /^(?:[\p{L}\p{N}_]|[.,]\d|\s*[%€$£]|\s+\d)/u.test(prompt.slice(index + point.length)) ||
      !/[\p{L}]/u.test(key) ||
      /[-./]$/u.test(key) ||
      rows.some((r) => r.label.toLowerCase() === key.toLowerCase())
    )
      return null;
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const matches = prompt.match(
      new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?:\\s*[:=]\\s*|\\s+)-?\\d`, "giu"),
    );
    if (matches?.length !== 1) return null;
    cursor = index + point.length;
    rows.push({ label: key, value: Number(parts[2]!.replace(",", ".")) });
  }
  return rows.length ? { rows, unit: unit ?? "" } : null;
}

// Resolve a series independently of its display name. Repeated month names must have unique source headings.
export function panelRows(prompt: string, series: WidgetPanel["series"]) {
  const data = new Map<string, NonNullable<ReturnType<typeof messageRows>> & { name: string }>();
  const spans = (series ?? []).map((s) => ({ s, index: s.after ? prompt.indexOf(s.after) : -1 }));
  for (const { s, index } of spans) {
    if (s.after && (index < 0 || prompt.lastIndexOf(s.after) !== index)) return null;
    const end = Math.min(prompt.length, ...spans.filter((t) => t.index > index).map((t) => t.index));
    const source = s.after ? prompt.slice(index + s.after.length, end) : prompt;
    const selected = messageRows(source, s.points);
    if (!selected) return null;
    data.set(s.id, { ...selected, name: s.label ?? s.after ?? s.id });
  }
  return data;
}
