import { z } from "zod";
import { hasChatSecret } from "./chat-secret";

// Only declarative data can cross this boundary. No expressions, resources or executable actions.
const clean = (s: string) => !/[\p{Cc}\p{Cf}<>]/u.test(s) && !hasChatSecret(s);
const text = (n: number) => z.string().trim().min(1).max(n).refine(clean);
const id = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/);
const title = text(96);
const base = { id, title: title.optional() };
const unique = (xs: readonly string[]) => new Set(xs).size === xs.length;
export const WidgetPlot = z.enum([
  "line",
  "bars",
  "metrics",
  "table",
  "donut",
  "area",
  "progress",
  "scatter",
  "heatmap",
  "waterfall",
  "funnel",
]);
const Series = z.strictObject({
  id,
  label: title.optional(),
  // For duplicate axis labels, constrain the source to the segment after this exact heading.
  after: text(64).optional(),
  points: z.array(text(90)).min(1).max(48),
});
const Leaf = z.discriminatedUnion("type", [
  z.strictObject({ ...base, type: z.literal("chart"), series: id, kind: WidgetPlot, compare: id.optional() }),
  z.strictObject({
    ...base,
    type: z.literal("stats"),
    series: id,
    metrics: z
      .array(z.enum(["sum", "mean", "min", "max", "first", "last", "change", "count"]))
      .min(1)
      .max(6)
      .refine(unique),
  }),
  z.strictObject({ ...base, type: z.literal("scenario"), series: id, costs: id.optional() }),
  z.strictObject({
    ...base,
    type: z.literal("work"),
    view: z.enum(["summary", "status", "trend", "people", "calendar", "timeline", "list", "gantt", "table"]),
    kind: WidgetPlot.optional(),
  }),
  z.strictObject({
    ...base,
    type: z.literal("steps"),
    style: z.enum(["flow", "checklist", "tree", "timeline"]),
    items: z
      .array(
        z.strictObject({
          label: title,
          detail: text(180).optional(),
          parent: z.int().min(0).max(19).optional(),
        }),
      )
      .min(1)
      .max(20)
      .refine((items) => items.every((item, i) => item.parent === undefined || item.parent < i)),
  }),
]);
export type WidgetLeaf = z.infer<typeof Leaf>;
const Block = z.union([
  Leaf,
  z.strictObject({
    ...base,
    type: z.enum(["tabs", "columns", "section"]),
    items: z.array(Leaf).min(1).max(5),
  }),
]);
export type WidgetBlock = z.infer<typeof Block>;
const days = z.union([z.literal(7), z.literal(30), z.literal(90)]);
export const WidgetPanel = z
  .strictObject({
    source: z.literal("panel"),
    title,
    series: z.array(Series).min(1).max(6).optional(),
    person: text(80).optional(),
    days: days.optional(),
    blocks: z.array(Block).min(1).max(10),
  })
  .refine((p) => {
    const ids = p.series?.map((s) => s.id) ?? [];
    const names: string[] = [];
    let work = false;
    for (const block of p.blocks) {
      const children = "items" in block && block.type !== "steps" ? block.items : [block];
      if ("items" in block && block.type !== "steps") names.push(block.id);
      for (const leaf of children) {
        names.push(leaf.id);
        if (leaf.type === "work") work = true;
        if ("series" in leaf && !ids.includes(leaf.series)) return false;
        if (leaf.type === "chart" && leaf.compare && !ids.includes(leaf.compare)) return false;
        if (leaf.type === "scenario" && leaf.costs && !ids.includes(leaf.costs)) return false;
      }
    }
    return unique(ids) && unique(names) && names.length <= 16 && ((!p.person && !p.days) || work);
  });
export type WidgetPanel = z.infer<typeof WidgetPanel>;
export const WidgetUpdate = z
  .strictObject({
    source: z.literal("update"),
    title: title.optional(),
    days: days.optional(),
    replace: z.array(Block).min(1).max(10).optional(),
    remove: z.array(id).min(1).max(10).optional(),
  })
  .refine((u) => !!(u.title || u.days || u.replace || u.remove));
export type WidgetUpdate = z.infer<typeof WidgetUpdate>;
export function applyWidgetUpdate(panel: WidgetPanel, patch: WidgetUpdate): WidgetPanel | null {
  const blocks = new Map(panel.blocks.map((b) => [b.id, b]));
  if (!unique([...(patch.remove ?? []), ...(patch.replace ?? []).map((b) => b.id)])) return null;
  for (const key of patch.remove ?? []) if (!blocks.delete(key)) return null;
  for (const b of patch.replace ?? []) blocks.set(b.id, b);
  return (
    WidgetPanel.safeParse({
      ...panel,
      title: patch.title ?? panel.title,
      days: patch.days ?? panel.days,
      blocks: [...blocks.values()],
    }).data ?? null
  );
}

export const WidgetMailDraft = z.strictObject({
  to: z.union([z.literal(""), z.email().max(254)]).default(""),
  subject: z
    .string()
    .max(200)
    .refine((s) => clean(s) && !!s.trim()),
  body: z
    .string()
    .max(6000)
    .refine((s) => !!s.trim() && !hasChatSecret(s) && !/[\p{Cc}\p{Cf}]/u.test(s.replace(/[\r\n\t]/g, ""))),
});
export type WidgetMailDraft = z.infer<typeof WidgetMailDraft>;
export const WidgetMail = z.strictObject({
  source: z.literal("mail"),
  drafts: z.array(WidgetMailDraft).min(1).max(5),
});
