import {
  canonicalJson,
  type MiniAppCollection,
  type MiniAppField,
  type MiniAppImpact,
  MiniAppManifest,
  MiniAppTransform,
  type MiniAppValue,
  matchesAppField,
} from "@ocw/contracts";
import { unsupported } from "./context";
import { appHash } from "./mini-app-version";

export type FieldRule = {
  id: string;
  source: string | null;
  operation: "copy" | "map" | "convert";
  values?: { from: MiniAppValue; to: MiniAppValue }[];
  fallback?: MiniAppValue;
};
export type CollectionPlan = {
  id: string;
  before: MiniAppCollection | null;
  after: MiniAppCollection;
  rules: FieldRule[];
  retain: string[];
};
const equal = (a: unknown, b: unknown) => canonicalJson(a) === canonicalJson(b);
const compare = (a: string, b: string) => (a === b ? 0 : a < b ? -1 : 1);
function meaning({ label: _, ...field }: MiniAppField) {
  return field;
}
function descriptor({ label: _, fields: __, ...c }: MiniAppCollection) {
  return { ...c, operations: [...c.operations].sort() };
}
function conversion(from: MiniAppField, to: MiniAppField) {
  if (from.type === to.type) return false;
  return from.type === "text" || to.type === "text";
}

/** Compile declarative steps into one total, deterministic rule for each target field.
 * Every input step must be consumed exactly once. No inference from labels or column order. */
export function planMiniAppChange(
  previous: MiniAppManifest | null,
  target: MiniAppManifest,
  input: readonly MiniAppTransform[],
  recovery = false,
) {
  const before = previous ? MiniAppManifest.parse(previous) : null;
  const after = MiniAppManifest.parse(target);
  const pending = input.map((t) => MiniAppTransform.parse(t));
  function take<K extends MiniAppTransform["kind"]>(kind: K, id: string, field: string) {
    const i = pending.findIndex(
      (t) => t.kind === kind && t.collectionId === id && (t.kind === "rename" ? t.to : t.field) === field,
    );
    if (i < 0) return undefined;
    return pending.splice(i, 1)[0] as Extract<MiniAppTransform, { kind: K }>;
  }
  const changes: MiniAppImpact["changes"] = [];
  const collections: CollectionPlan[] = [];
  let compatible = true;
  for (const old of before?.collections ?? []) {
    // Never orphan an entire source implicitly. Remove its fields only with explicit retained reversals.
    if (!after.collections.some((c) => c.id === old.id)) throw unsupported();
  }
  for (const next of after.collections) {
    const collectionId = next.id;
    const old = before?.collections.find((c) => c.id === next.id) ?? null;
    if (!old) {
      collections.push({ id: collectionId, before: null, after: next, rules: [], retain: [] });
      changes.push({ kind: "added", collectionId });
      if (before) compatible = false;
      continue;
    }
    if (
      old.source.kind !== next.source.kind ||
      (old.source.kind === "board" && !equal(old.source, next.source)) ||
      (old.mode === "personal" && next.mode !== "personal") ||
      (old.mode === "edit_own" && next.mode === "shared")
    )
      throw unsupported();
    if (!equal(descriptor(old), descriptor(next))) {
      changes.push({ kind: "changed", collectionId });
      compatible = false;
    }
    const used = new Set<string>();
    const retain: string[] = [];
    const rules: FieldRule[] = [];
    for (const field of next.fields) {
      const id = field.id;
      const rename = take("rename", collectionId, id);
      const source = old.fields.find((f) => f.id === (rename?.from ?? id));
      if (rename && (!source || old.fields.some((f) => f.id === id))) throw unsupported();
      if (source) {
        if (used.has(source.id)) throw unsupported();
        used.add(source.id);
      }
      const convert = take("convert", collectionId, id);
      const mapping = take("map", collectionId, id);
      const constant = take("default", collectionId, id);
      if (old.source.kind !== "documents" && (rename || convert || mapping || constant)) throw unsupported();
      if (constant && (!matchesAppField(field, constant.value) || source?.required)) throw unsupported();
      const rule: FieldRule = { id, source: source?.id ?? null, operation: "copy" };
      if (constant) rule.fallback = constant.value;
      else if (field.required && !source?.required) {
        if (field.default !== undefined) rule.fallback = field.default;
        else if (!recovery && old.source.kind === "documents") throw unsupported();
      }
      if (convert) {
        if (!source || mapping || convert.to !== field.type || !conversion(source, field))
          throw unsupported();
        rule.operation = "convert";
      } else if (mapping) {
        if (!source) throw unsupported();
        const seen = new Set<MiniAppValue>();
        for (const pair of mapping.values) {
          if (!matchesAppField(source, pair.from) || !matchesAppField(field, pair.to) || seen.has(pair.from))
            throw unsupported();
          seen.add(pair.from);
        }
        rule.operation = "map";
        rule.values = [...mapping.values].sort((a, b) =>
          compare(canonicalJson(a.from), canonicalJson(b.from)),
        );
      } else if (source && source.type !== field.type) throw unsupported();
      rules.push(rule);
      if (!source) {
        changes.push({ kind: "added", collectionId, field: id });
        if (field.required || field.default !== undefined || constant) compatible = false;
      } else if (!equal(meaning(source), meaning(field)) || mapping || constant) {
        changes.push({ kind: "changed", collectionId, field: id });
        compatible = false;
      }
    }
    for (const oldField of old.fields)
      if (!used.has(oldField.id)) {
        if (old.source.kind !== "documents" || !take("retain", collectionId, oldField.id))
          throw unsupported();
        retain.push(oldField.id);
        changes.push({ kind: "removed", collectionId, field: oldField.id });
        compatible = false;
      }
    // Submission answers are immutable. A new form needs its own collection if old answers would change shape.
    if (old.source.kind === "submissions" && !equal(old.fields.map(meaning), next.fields.map(meaning)))
      throw unsupported();
    collections.push({ id: collectionId, before: old, after: next, rules, retain });
  }
  if (pending.length || (recovery && !before)) throw unsupported();
  const kind: MiniAppImpact["kind"] = recovery ? "recovery" : compatible ? "publish" : "migration";
  const plan = { kind, changes, collections };
  return { ...plan, transformHash: appHash("transform", plan) };
}
export type ChangePlan = ReturnType<typeof planMiniAppChange>;
