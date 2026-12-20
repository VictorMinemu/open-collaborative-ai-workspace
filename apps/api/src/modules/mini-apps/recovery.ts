import { checkedAppRow, type MiniAppTransform, type MiniAppValue, type MiniAppValues } from "@ocw/contracts";
import type { ChangePlan, FieldRule } from "./changes";
import { unsupported } from "./context";

type Retained = { before: MiniAppValues; after: MiniAppValues };
function projection(rule: FieldRule, value: MiniAppValue, type: string): MiniAppValue | null {
  if (rule.operation === "copy") return value;
  if (rule.operation === "map") return rule.values?.find((entry) => entry.from === value)?.to ?? null;
  if (type === "text") return String(value);
  if (typeof value !== "string") return null;
  if (type === "boolean") return value === "true" ? true : value === "false" ? false : null;
  if (type === "number") {
    const number = Number(value);
    return Number.isFinite(number) && String(number) === value ? number : null;
  }
  return value;
}

/** The reference implementation for entitled samples. Private rows use the same rule set in SQL.
 * Restore only unmodified inputs. Current absence after a deletion must win over a retained value. */
export function applyAppRowPlan(plan: ChangePlan, id: string, input: MiniAppValues, old?: Retained) {
  const collection = plan.collections.find((c) => c.id === id);
  if (!collection?.before || !checkedAppRow(collection.before, input)) return null;
  const out: MiniAppValues = {};
  for (const rule of collection.rules) {
    const field = collection.after.fields.find((f) => f.id === rule.id);
    if (!field) return null;
    const source = rule.source;
    const current = source ? input[source] : undefined;
    const prior = old?.before[rule.id];
    if (
      plan.kind === "recovery" &&
      old &&
      (!source || current === old.after[source]) &&
      prior !== undefined
    ) {
      out[rule.id] = prior;
    } else if (current !== undefined) {
      const value = projection(rule, current, field.type);
      if (value === null) return null;
      out[rule.id] = value;
    } else if (rule.fallback !== undefined) out[rule.id] = rule.fallback;
  }
  return checkedAppRow(collection.after, out);
}

export function reverseAppMappings(plan: ChangePlan) {
  const result: MiniAppTransform[] = [];
  for (const { id: collectionId, rules, before } of plan.collections) {
    if (!before) continue;
    for (const rule of rules) {
      const field = rule.source;
      if (!field) {
        result.push({ kind: "retain", collectionId, field: rule.id });
        continue;
      }
      if (rule.id !== field) result.push({ kind: "rename", collectionId, from: rule.id, to: field });
      if (rule.operation === "convert") {
        const source = before.fields.find((f) => f.id === field);
        if (!source) throw unsupported();
        result.push({ kind: "convert", collectionId, field, to: source.type });
      } else if (rule.values) {
        const values = rule.values.map(({ from, to }) => ({ from: to, to: from }));
        if (new Set(values.map((entry) => entry.from)).size !== values.length) throw unsupported();
        result.push({ kind: "map", collectionId, field, values });
      }
    }
  }
  return result;
}
