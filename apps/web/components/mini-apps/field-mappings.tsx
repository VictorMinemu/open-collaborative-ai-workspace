"use client";

import {
  type MiniAppField,
  type MiniAppManifest,
  type MiniAppTransform,
  type MiniAppValue,
  matchesAppField,
} from "@ocw/contracts";
import { useId } from "react";

export type FieldChoices = Record<string, string>;

function valueFor(field: MiniAppField, text: string | undefined): MiniAppValue | undefined {
  if (text === undefined || text.trim() === "") return undefined;
  const result =
    field.type === "boolean"
      ? text === "true"
        ? true
        : text === "false"
          ? false
          : undefined
      : field.type === "number"
        ? Number(text)
        : text;
  if (!matchesAppField(field, result)) throw new Error("Check the default for " + field.label + ".");
  return result;
}

/** IDs select fields. Captions are display-only and no unreviewed default is invented. */
export function selectedMappings(
  before: MiniAppManifest | null,
  after: MiniAppManifest,
  choices: FieldChoices,
  recovery = false,
) {
  const transforms: MiniAppTransform[] = [];
  for (const c of after.collections) {
    const old = before?.collections.find((o) => o.id === c.id);
    if (old?.source.kind !== "documents" || c.source.kind !== "documents") continue;
    const collectionId = c.id;
    const renames = new Map<string, MiniAppField>();
    if (!recovery)
      for (const prior of old.fields)
        if (!c.fields.some((f) => f.id === prior.id)) {
          const target = choices[collectionId + ".rename." + prior.id];
          if (!target) transforms.push({ kind: "retain", collectionId, field: prior.id });
          else {
            if (renames.has(target))
              throw new Error("Choose a different destination for each renamed field.");
            transforms.push({ kind: "rename", collectionId, from: prior.id, to: target });
            renames.set(target, prior);
          }
        }
    for (const next of c.fields) {
      const field = next.id;
      const prior = renames.get(field) ?? old.fields.find((f) => f.id === field);
      if (!recovery && prior) {
        if (prior.type !== next.type)
          transforms.push({ kind: "convert", collectionId, field, to: next.type });
        else if (prior.type === "choice" && next.type === "choice") {
          const values = prior.choices.map((from, index) => ({
            from,
            to: choices[collectionId + ".choice." + field + "." + index] ?? from,
          }));
          if (values.some((pair) => pair.from !== pair.to))
            transforms.push({ kind: "map", collectionId, field, values });
        }
      }
      const value = valueFor(next, choices[collectionId + ".default." + field]);
      if (value !== undefined && !prior?.required)
        transforms.push({ kind: "default", collectionId, field, value });
    }
  }
  return transforms;
}

const inputStyle = "min-h-11 w-full min-w-0 rounded-md border bg-background px-3 text-base sm:text-sm";
export function FieldMappings({
  before,
  after,
  values,
  onChange,
  recovery = false,
}: {
  before: MiniAppManifest | null;
  after: MiniAppManifest;
  values: FieldChoices;
  onChange: (next: FieldChoices) => void;
  recovery?: boolean;
}) {
  const prefix = useId();
  const adjust = (key: string, value: string) => onChange({ ...values, [key]: value });
  return after.collections.map((c) => {
    const old = before?.collections.find((o) => o.id === c.id);
    if (!old || c.source.kind !== "documents" || old.source.kind !== "documents") return null;
    const added = c.fields.filter((f) => !old.fields.some((p) => p.id === f.id));
    const removed = recovery ? [] : old.fields.filter((p) => !c.fields.some((f) => p.id === f.id));
    const needed = c.fields.filter(
      (f) => f.required && !old.fields.some((p) => p.id === f.id && p.required) && f.default === undefined,
    );
    const changed = recovery
      ? []
      : old.fields.flatMap((prior) => {
          if (prior.type !== "choice") return [];
          const next = c.fields.find((f) => f.id === prior.id);
          return next?.type === "choice" && prior.choices.some((v) => !next.choices.includes(v))
            ? [{ prior, next }]
            : [];
        });
    if (!needed.length && !removed.length && !changed.length) return null;
    return (
      <fieldset key={c.id} className="grid min-w-0 gap-3 rounded-lg border p-3 text-sm">
        <legend className="px-1 font-medium">{c.label} · Field mappings</legend>
        {removed.map((prior) => {
          const key = c.id + ".rename." + prior.id;
          return (
            <label className="grid min-w-0 gap-1" key={key} htmlFor={prefix + key}>
              {prior.label}
              <select
                id={prefix + key}
                className={inputStyle}
                value={values[key] ?? ""}
                onChange={(e) => adjust(key, e.currentTarget.value)}
              >
                <option value="">Keep privately for recovery</option>
                {added.map((f) => (
                  <option key={f.id} value={f.id}>
                    Move to {f.label} ({f.id})
                  </option>
                ))}
              </select>
            </label>
          );
        })}
        {changed.flatMap(({ prior, next }) =>
          prior.choices.map((v, index) => {
            const key = c.id + ".choice." + prior.id + "." + index;
            return (
              <label key={key} htmlFor={prefix + key} className="grid min-w-0 gap-1">
                {prior.label} · {v}
                <select
                  id={prefix + key}
                  className={inputStyle}
                  value={values[key] ?? (next.choices.includes(v) ? v : "")}
                  onChange={(e) => adjust(key, e.currentTarget.value)}
                >
                  <option value="">Choose a value</option>
                  {next.choices.map((choice) => (
                    <option key={choice}>{choice}</option>
                  ))}
                </select>
              </label>
            );
          }),
        )}
        {needed.map((f) => {
          const key = c.id + ".default." + f.id;
          if (removed.some((p) => p.required && values[c.id + ".rename." + p.id] === f.id)) return null;
          const options = f.type === "choice" ? f.choices : f.type === "boolean" ? ["true", "false"] : null;
          return (
            <label key={key} htmlFor={prefix + key} className="grid min-w-0 gap-1">
              Default for {f.label}
              {options ? (
                <select
                  id={prefix + key}
                  className={inputStyle}
                  value={values[key] ?? ""}
                  onChange={(e) => adjust(key, e.currentTarget.value)}
                >
                  <option value="">Choose a value</option>
                  {options.map((v) => (
                    <option key={v}>{v}</option>
                  ))}
                </select>
              ) : (
                <input
                  id={prefix + key}
                  className={inputStyle}
                  type={f.type === "date" ? "date" : f.type === "number" ? "number" : "text"}
                  value={values[key] ?? ""}
                  onChange={(e) => adjust(key, e.currentTarget.value)}
                />
              )}
            </label>
          );
        })}
      </fieldset>
    );
  });
}
