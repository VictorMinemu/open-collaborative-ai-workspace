import { z } from "zod";
import { miniAppLimits as limits } from "./mini-app-limits";
import {
  type MiniAppCollection,
  MiniAppKey,
  type MiniAppManifest,
  type MiniAppOperation,
} from "./mini-app-schema";

export const miniAppTags = [
  "section",
  "h1",
  "h2",
  "h3",
  "p",
  "strong",
  "small",
  "span",
  "label",
  "input",
  "textarea",
  "select",
  "option",
  "button",
  "ul",
  "ol",
  "li",
  "table",
  "thead",
  "tbody",
  "tr",
  "td",
  "th",
  "#text",
] as const;
export const miniAppBindings = [
  "query",
  "get",
  "count",
  "month",
  "date",
  "select",
  "value",
  "missing",
  "when",
  "input",
  "create",
  "update",
  "delete",
  "next",
] as const;
export const MiniAppNode = z.strictObject({
  tag: z.enum(miniAppTags),
  parent: z
    .int()
    .min(0)
    .max(limits.nodes - 1)
    .nullable(),
  text: z
    .string()
    .min(1)
    .max(limits.sourceBytes)
    .refine((s) => s.isWellFormed() && !s.includes("\0"))
    .optional(),
  alias: MiniAppKey.optional(),
  field: MiniAppKey.optional(),
  op: z.enum(miniAppBindings).optional(),
  type: z.enum(["text", "date", "month", "number", "checkbox"]).optional(),
});
export type MiniAppNode = z.infer<typeof MiniAppNode>;
export const MiniAppView = z.array(MiniAppNode).min(1).max(limits.nodes);
export type MiniAppView = z.infer<typeof MiniAppView>;

const requirements: Record<NonNullable<MiniAppNode["op"]>, MiniAppOperation> = {
  query: "query",
  get: "get",
  count: "count",
  month: "query",
  date: "query",
  select: "get",
  value: "query",
  missing: "query",
  when: "query",
  input: "create",
  create: "create",
  update: "update",
  delete: "delete",
  next: "query",
};
const buttons = ["create", "update", "delete", "select", "next"];
const boundFields = ["value", "when", "missing", "input", "date", "month"];

/** Flat preorder indexes avoid recursive parsing of authored trees. Bindings inherit exactly one source.
 * No control or conditional can change a destination or depend on another collection. */
export function checkedMiniAppView(manifest: MiniAppManifest, input: unknown): MiniAppView | null {
  const parsed = MiniAppView.safeParse(input);
  if (!parsed.success) return null;
  const nodes = parsed.data;
  const parents: number[] = [];
  const scopes: (MiniAppCollection | undefined)[] = [];
  const children = nodes.map(() => [] as MiniAppNode[]);
  for (const [index, node] of nodes.entries()) {
    const { tag, parent, op, field, type, alias, text } = node;
    if (parent === null) parents.length = 0;
    else {
      const position = parents.indexOf(parent);
      if (position === -1 || position + 2 > limits.depth) return null;
      parents.length = position + 1;
      children[parent]?.push(node);
    }
    const above = parents.map((i) => nodes[i] as MiniAppNode);
    const outer = above.at(-1);
    const inherited = parent === null ? undefined : scopes[parent];
    if (alias && (inherited || tag !== "section")) return null;
    const collection = alias ? manifest.collections.find((c) => c.alias === alias) : inherited;
    if (alias && !collection) return null;
    scopes.push(collection);
    parents.push(index);
    if (tag === "#text") {
      if (
        !text ||
        alias ||
        op ||
        field ||
        type ||
        !outer ||
        ["table", "thead", "tbody", "tr", "ul", "ol", "select", "input"].includes(outer.tag)
      )
        return null;
      continue;
    }
    if (
      text ||
      (!outer && tag !== "section") ||
      (outer && ["input", "textarea", "#text", "option", "button"].includes(outer.tag))
    )
      return null;
    if (tag === "li" && outer?.tag !== "ul" && outer?.tag !== "ol") return null;
    if (
      outer &&
      ((["ul", "ol"].includes(outer.tag) && tag !== "li") ||
        (outer.tag === "select" && tag !== "option") ||
        (outer.tag === "table" && !["thead", "tbody"].includes(tag)) ||
        (["thead", "tbody"].includes(outer.tag) && tag !== "tr") ||
        (outer.tag === "tr" && !["th", "td"].includes(tag)))
    )
      return null;
    const control = ["input", "textarea", "select"].includes(tag);
    if (control && (outer?.tag !== "label" || !op || !["input", "date", "month"].includes(op))) return null;
    if ((tag === "input") !== !!type || (tag === "button") !== buttons.includes(op ?? "")) return null;
    if (!!field !== boundFields.includes(op ?? "")) return null;
    if (!op) continue;
    if (!collection) return null;
    const allowed = collection.operations;
    const binding = collection.fields.find((f) => f.id === field);
    if (field && !binding) return null;
    const inside = above.find((a) => a.op === "query" || a.op === "get");
    if (op === "input") {
      if (!control || !binding?.writable || !allowed.includes(inside ? "update" : "create")) return null;
      const expected = {
        text: "text",
        date: "date",
        number: "number",
        boolean: "checkbox",
        choice: "select",
      }[binding.type];
      if (
        tag === "textarea"
          ? binding.type !== "text"
          : tag === "select"
            ? binding.type !== "choice"
            : type !== expected
      )
        return null;
    } else {
      const operation =
        inside?.op === "get" && ["value", "missing", "when"].includes(op) ? "get" : requirements[op];
      if (!allowed.includes(operation)) return null;
    }
    if (
      (op === "month" || op === "date") &&
      (tag !== "input" || type !== op || binding?.type !== "date" || inside)
    )
      return null;
    if ((op === "query" || op === "get") && (inside || !["section", "ul", "ol", "tbody"].includes(tag)))
      return null;
    if (["select", "update", "delete", "value", "missing", "when"].includes(op) && !inside) return null;
    if (["create", "next", "count"].includes(op) && inside) return null;
    if (op === "when" && binding?.type !== "boolean") return null;
    if (above.some((a) => a.op === "missing" || a.op === "when") && (control || tag === "button"))
      return null;
  }
  for (const [i, node] of nodes.entries()) {
    const direct = children[i] ?? [];
    if (
      node.tag === "label" &&
      (!direct.some((n) => n.tag === "#text" && n.text?.trim()) ||
        direct.filter((n) => ["input", "textarea", "select"].includes(n.tag)).length !== 1)
    )
      return null;
    if (
      (node.tag === "button" || node.tag === "option") &&
      (direct.length !== 1 || direct[0]?.tag !== "#text" || !direct[0]?.text?.trim())
    )
      return null;
    if (node.tag === "select" && direct.length) {
      const def = scopes[i]?.fields.find((f) => f.id === node.field);
      if (
        def?.type !== "choice" ||
        direct.length !== def.choices.length ||
        direct.some((option, j) => children[nodes.indexOf(option)]?.[0]?.text !== def.choices[j])
      )
        return null;
    }
    if ((node.op === "value" || node.op === "count") && direct.length) return null;
  }
  return nodes;
}
