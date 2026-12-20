import { z } from "zod";
import { Id } from "./common";
import { miniAppLimits as limits, miniAppFits } from "./mini-app-limits";
import { redactSecrets } from "./sensitive-data";

export const MiniAppKey = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,39}$/)
  .refine((key) => key !== "prototype" && !Object.hasOwn(Object.prototype, key));
export const MiniAppDigest = z.string().regex(/^[0-9a-f]{64}$/);
export const MiniAppText = z
  .string()
  .max(limits.rowBytes)
  .refine((s) => s.isWellFormed() && !s.includes("\0"));
export const MiniAppLabel = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine(
    (s) =>
      s.isWellFormed() &&
      ![...s].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127) &&
      !/[\u202a-\u202e\u2066-\u2069]/u.test(s) &&
      redactSecrets(s) === s,
  );
export const MiniAppValue = z.union([
  MiniAppText,
  z.number().finite().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER),
  z.boolean(),
]);
export type MiniAppValue = z.infer<typeof MiniAppValue>;
export const MiniAppValues = z
  .unknown()
  .refine((value) => miniAppFits(value, limits.rowBytes))
  .pipe(z.record(MiniAppKey, MiniAppValue).refine((obj) => Object.keys(obj).length <= limits.fields));
export type MiniAppValues = z.infer<typeof MiniAppValues>;
export const MiniAppMode = z.enum(["personal", "shared", "edit_own"]);
export const MiniAppOperation = z.enum([
  "get",
  "query",
  "count",
  "create",
  "update",
  "delete",
  "subscribe",
  "export",
]);
export type MiniAppOperation = z.infer<typeof MiniAppOperation>;
export function miniAppUnique<T>(items: readonly T[]): boolean {
  return new Set(items).size === items.length;
}
const common = {
  id: MiniAppKey,
  label: MiniAppLabel,
  required: z.boolean(),
  writable: z.boolean(),
  default: MiniAppValue.optional(),
};
const Field = z.discriminatedUnion("type", [
  z.strictObject({ ...common, type: z.literal("text"), maxLength: z.int().min(1).max(limits.rowBytes) }),
  z.strictObject({ ...common, type: z.literal("date") }),
  z.strictObject({
    ...common,
    type: z.literal("number"),
    min: z.number().finite(),
    max: z.number().finite(),
    precision: z.int().min(0).max(6),
  }),
  z.strictObject({ ...common, type: z.literal("boolean") }),
  z.strictObject({
    ...common,
    type: z.literal("choice"),
    choices: z.array(MiniAppLabel).min(1).max(limits.choices).refine(miniAppUnique),
  }),
]);
export type MiniAppField = z.infer<typeof Field>;
export const MiniAppField = Field.refine(
  (field) =>
    field.type !== "number" ||
    (field.min <= field.max &&
      [field.min, field.max].every((n) => Math.abs(n * 10 ** field.precision) <= Number.MAX_SAFE_INTEGER)),
).refine(
  (field) =>
    field.default === undefined ||
    (matchesAppField(field, field.default) &&
      (typeof field.default !== "string" || redactSecrets(field.default) === field.default)),
);
const date = z.iso.date();
export function matchesAppField(field: MiniAppField, value: unknown): boolean {
  switch (field.type) {
    case "text":
      return (
        typeof value === "string" &&
        value.length <= field.maxLength &&
        (!field.required || value.trim().length > 0)
      );
    case "date":
      return typeof value === "string" && !value.startsWith("0000-") && date.safeParse(value).success;
    case "choice":
      return typeof value === "string" && field.choices.includes(value);
    case "boolean":
      return typeof value === "boolean";
    case "number":
      return (
        typeof value === "number" &&
        Number.isFinite(value) &&
        value >= field.min &&
        value <= field.max &&
        Number(value.toFixed(field.precision)) === value
      );
  }
}

export const MiniAppSource = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("documents"),
    publicFields: z.array(MiniAppKey).max(limits.fields).refine(miniAppUnique),
  }),
  z.strictObject({ kind: z.literal("submissions") }),
  z.strictObject({ kind: z.literal("board"), channelId: Id, templateId: Id.nullable() }),
]);
export type MiniAppSource = z.infer<typeof MiniAppSource>;
export const MiniAppCollection = z
  .strictObject({
    id: Id,
    alias: MiniAppKey,
    label: MiniAppLabel,
    source: MiniAppSource,
    mode: MiniAppMode,
    fields: z
      .array(MiniAppField)
      .min(1)
      .max(limits.fields)
      .refine((items) => miniAppUnique(items.map((f) => f.id))),
    operations: z.array(MiniAppOperation).min(1).max(8).refine(miniAppUnique),
  })
  .refine((c) => {
    const fields = new Set(c.fields.map((f) => f.id));
    if (
      c.source.kind === "documents" &&
      c.source.publicFields.length &&
      (c.mode !== "shared" || !c.source.publicFields.every((id) => fields.has(id)))
    )
      return false;
    if (c.source.kind === "board" && (c.mode !== "shared" || c.fields.some((f) => f.default !== undefined)))
      return false;
    if (
      c.source.kind === "submissions" &&
      (c.mode !== "shared" ||
        c.operations.some((op) => !["get", "query", "count", "create"].includes(op)) ||
        c.fields.some((f) => !f.writable || f.default !== undefined))
    )
      return false;
    if (
      c.operations.includes("create") &&
      c.fields.some((f) => f.required && !f.writable && f.default === undefined)
    )
      return false;
    return true;
  });
export type MiniAppCollection = z.infer<typeof MiniAppCollection>;
export const MiniAppManifest = z
  .unknown()
  .refine((value) => miniAppFits(value, limits.manifestBytes))
  .pipe(
    z
      .strictObject({
        abi: z.literal(1),
        title: MiniAppLabel,
        kind: z.enum(["page", "widget", "form"]),
        collections: z.array(MiniAppCollection).max(limits.collections),
      })
      .refine(
        (m) =>
          miniAppUnique(m.collections.map((c) => c.id)) &&
          miniAppUnique(m.collections.map((c) => c.alias)) &&
          m.collections.filter((c) => c.source.kind === "board").length <= limits.boards,
      ),
  );
export type MiniAppManifest = z.infer<typeof MiniAppManifest>;

/** Null is never a field value. Only an explicit unset may delete an optional field. */
export function checkedAppRow(
  collection: MiniAppCollection,
  input: unknown,
  defaults = false,
): MiniAppValues | null {
  const parsed = MiniAppValues.safeParse(input);
  if (!parsed.success) return null;
  const values = parsed.data;
  if (Object.keys(values).some((id) => !collection.fields.some((field) => field.id === id))) return null;
  for (const field of collection.fields) {
    if (!Object.hasOwn(values, field.id) && defaults && field.default !== undefined)
      values[field.id] = field.default;
    if (Object.hasOwn(values, field.id) ? !matchesAppField(field, values[field.id]) : field.required)
      return null;
  }
  return miniAppFits(values, limits.rowBytes) ? values : null;
}

export function changeAppRow(
  collection: MiniAppCollection,
  current: MiniAppValues,
  patch: MiniAppValues,
  unset: readonly string[],
): MiniAppValues | null {
  const changes = [...Object.keys(patch), ...unset];
  if (
    !changes.length ||
    !miniAppUnique(changes) ||
    !changes.every((key) => collection.fields.some((f) => f.id === key && f.writable))
  )
    return null;
  const next = { ...current, ...patch };
  for (const key of unset) delete next[key];
  return checkedAppRow(collection, next);
}
