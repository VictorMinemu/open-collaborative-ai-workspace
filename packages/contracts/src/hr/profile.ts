import { z } from "zod";
import { ActionHash } from "../approvals";
import { Id, IsoDateTime } from "../common";
import { assertIsoDate } from "./dates";

/**
 * Phase 07.21 (D-02, D-21, D-22, PD-07, PD-08; ADR-0056): what HR collects about a person is configuration, a list of
 * fields per organization (preset A by default, never bank data). The values are personal data read only by the
 * person and the managers. Validation and completeness are computed here, once, for every tier; never in the browser.
 * `schemas.ts` imports `HrProfileFields` and `HrProfileState` from this module, so this module never imports values
 * from `schemas.ts`.
 */

// ── Constants ──────────────────────────────────────────────────────────────────────────────────────────────────────

export const HR_PROFILE_FIELDS_MAX = 20;

/** Characters per value by kind, and the stored values' JSON size. */
export const HR_PROFILE_LIMITS = { text: 200, textarea: 1000, valuesBytes: 8192 } as const;

const MIN_DATE = "1900-01-01";
const COUNTRY_RE = /^[A-Z]{2}$/;
const PHONE_RE = /^\+?[0-9 ()-]{6,24}$/;
const LINE_BREAK_RE = /[\r\n]/;

// ── Vocabulary ─────────────────────────────────────────────────────────────────────────────────────────────────────

export const HrProfileFieldKind = z.enum(["text", "date", "country", "phone", "textarea"]);
export type HrProfileFieldKind = z.infer<typeof HrProfileFieldKind>;

/**
 * A stable field key: lowercase, starts with a letter, 2-32 characters, never the name of an `Object.prototype` member
 * (review WR-08: a label "Constructor" would give `constructor`, and a plain-object lookup of a missing value would
 * return a function).
 */
export const HrProfileFieldKey = z
  .string()
  .regex(/^[a-z][a-z0-9_]{1,31}$/, "must be a key like legal_name")
  .refine((k) => !(k in Object.prototype), "must not be a reserved name");
export type HrProfileFieldKey = z.infer<typeof HrProfileFieldKey>;

export const HrProfileField = z.strictObject({
  key: HrProfileFieldKey,
  label: z.string().trim().min(1).max(60),
  kind: HrProfileFieldKind,
  required: z.boolean(),
});
export type HrProfileField = z.infer<typeof HrProfileField>;

/** The organization's field list (D-21): at most 20, keys unique. An empty list means "collect nothing". */
export const HrProfileFields = z
  .array(HrProfileField)
  .max(HR_PROFILE_FIELDS_MAX)
  .refine((fields) => new Set(fields.map((f) => f.key)).size === fields.length, {
    message: "profile field keys must be unique",
  });
export type HrProfileFields = z.infer<typeof HrProfileFields>;

/** Preset A (D-21): identity, contact and emergency contact. Never a bank or transfer field (D-02). */
export const HR_PROFILE_PRESET_A: HrProfileFields = [
  { key: "legal_name", label: "Full legal name", kind: "text", required: true },
  { key: "id_number", label: "ID document number", kind: "text", required: true },
  { key: "address", label: "Address", kind: "textarea", required: true },
  { key: "country", label: "Country", kind: "country", required: true },
  { key: "phone", label: "Phone", kind: "phone", required: true },
  { key: "birth_date", label: "Birth date", kind: "date", required: true },
  {
    key: "emergency_contact",
    label: "Emergency contact (name and phone)",
    kind: "textarea",
    required: false,
  },
];

/** A person's values: field key → string. Bounded so a stored version stays small. */
export const HrProfileValues = z
  .record(HrProfileFieldKey, z.string().max(HR_PROFILE_LIMITS.textarea))
  .refine((values) => Object.keys(values).length <= HR_PROFILE_FIELDS_MAX, {
    message: `at most ${HR_PROFILE_FIELDS_MAX} values`,
  });
export type HrProfileValues = z.infer<typeof HrProfileValues>;

/** Who wrote a version (PD-07): the person in the panel, the agent's confirmed summary, a manager, an Excel import. */
export const HrProfileVia = z.enum(["panel", "agent", "manager", "import"]);
export type HrProfileVia = z.infer<typeof HrProfileVia>;

export const HrProfileState = z.enum(["no_fields", "not_started", "incomplete", "complete"]);
export type HrProfileState = z.infer<typeof HrProfileState>;

/** `proposed` waits for the asker's `hr.profile_confirm`; the current values are the latest `confirmed` version. */
export const HrProfileVersionState = z.enum(["proposed", "confirmed"]);
export type HrProfileVersionState = z.infer<typeof HrProfileVersionState>;

/** `invalid`: the input is not a record of strings (the API refuses it before, with `HrProfilePut`). */
export const HrProfileErrorCode = z.enum([
  "unknown_field",
  "too_long",
  "multiline",
  "date_invalid",
  "country_invalid",
  "phone_invalid",
  "invalid",
]);
export type HrProfileErrorCode = z.infer<typeof HrProfileErrorCode>;

export interface HrProfileError {
  /** The offending key ("" when the input is not an object). Never the value (PD-08). */
  key: string;
  code: HrProfileErrorCode;
}

export type HrProfileParse = { ok: true; values: HrProfileValues } | { ok: false; errors: HrProfileError[] };

// ── Pure functions ─────────────────────────────────────────────────────────────────────────────────────────────────

function isRealDate(value: string): boolean {
  try {
    assertIsoDate(value);
    return value >= MIN_DATE;
  } catch {
    return false;
  }
}

function checkValue(kind: HrProfileFieldKind, value: string): HrProfileErrorCode | null {
  switch (kind) {
    case "text":
      if (value.length > HR_PROFILE_LIMITS.text) return "too_long";
      return LINE_BREAK_RE.test(value) ? "multiline" : null;
    case "textarea":
      return value.length > HR_PROFILE_LIMITS.textarea ? "too_long" : null;
    case "date":
      return isRealDate(value) ? null : "date_invalid";
    case "country":
      return COUNTRY_RE.test(value) ? null : "country_invalid";
    case "phone":
      return PHONE_RE.test(value) ? null : "phone_invalid";
  }
}

/**
 * Validates `values` against the organization's `fields` (D-21). Values are trimmed; an empty value is absent. Every
 * error is reported (key and code, never the value) in input order. Never throws.
 */
export function parseProfileValues(
  fields: readonly HrProfileField[],
  values: Record<string, string>,
): HrProfileParse {
  if (typeof values !== "object" || values === null || Array.isArray(values)) {
    return { ok: false, errors: [{ key: "", code: "invalid" }] };
  }
  const byKey = new Map(fields.map((f) => [f.key, f]));
  const errors: HrProfileError[] = [];
  const out: HrProfileValues = {};
  for (const key of Object.keys(values)) {
    const field = byKey.get(key);
    if (!field) {
      errors.push({ key, code: "unknown_field" });
      continue;
    }
    const raw: unknown = values[key];
    if (typeof raw !== "string") {
      errors.push({ key, code: "invalid" });
      continue;
    }
    const value = raw.trim();
    if (value === "") continue;
    const code = checkValue(field.kind, value);
    if (code) errors.push({ key, code });
    else out[key] = value;
  }
  return errors.length ? { ok: false, errors } : { ok: true, values: out };
}

/**
 * The value stored under `key`, or "" when there is none: own string properties only, so a key that names an
 * `Object.prototype` member never reads the prototype (review WR-08). Every reader of profile values by key uses it.
 */
export function profileValueOf(values: Readonly<Record<string, string>>, key: string): string {
  if (!Object.hasOwn(values, key)) return "";
  const value: unknown = values[key];
  return typeof value === "string" ? value : "";
}

function hasValue(values: Readonly<Record<string, string>>, key: string): boolean {
  if (!Object.hasOwn(values, key)) return false;
  const value: unknown = values[key];
  return typeof value === "string" && value.trim() !== "";
}

/** The labels of required fields without a non-empty value, in field order (D-22). */
export function missingRequired(
  fields: readonly HrProfileField[],
  values: Readonly<Record<string, string>>,
): string[] {
  return fields.filter((f) => f.required && !hasValue(values, f.key)).map((f) => f.label);
}

/** `no_fields` (nothing configured), `not_started` (no value), `incomplete` (a required one missing), `complete`. */
export function profileState(
  fields: readonly HrProfileField[],
  values: Readonly<Record<string, string>>,
): HrProfileState {
  if (fields.length === 0) return "no_fields";
  if (!fields.some((f) => hasValue(values, f.key))) return "not_started";
  return missingRequired(fields, values).length ? "incomplete" : "complete";
}

// ── DTOs ───────────────────────────────────────────────────────────────────────────────────────────────────────────

/** One version in the person's history (labels and who, never the values). */
export const HrProfileVersion = z.strictObject({
  id: Id,
  via: HrProfileVia,
  state: HrProfileVersionState,
  by: z.strictObject({ userId: Id.nullable(), agentId: Id.nullable(), label: z.string().max(200) }),
  createdAt: IsoDateTime,
});
export type HrProfileVersion = z.infer<typeof HrProfileVersion>;

/** `GET /hr/me/profile` and `GET /hr/people/:id/profile` (the person and managers only, PD-08). */
export const HrProfileView = z.strictObject({
  personId: Id,
  displayName: z.string().trim().min(1).max(120),
  fields: HrProfileFields,
  values: HrProfileValues,
  state: HrProfileState,
  missing: z.array(z.string().max(60)).max(HR_PROFILE_FIELDS_MAX),
  updatedAt: IsoDateTime.nullable(),
  updatedVia: HrProfileVia.nullable(),
  /** The current (latest confirmed) version, null before any: a save names it as its base (review WR-04). */
  currentVersionId: Id.nullable(),
  /** The agent's proposal waiting for this viewer's `hr.profile_confirm` (PD-07). */
  pending: z
    .strictObject({ approvalId: Id, actionHash: ActionHash, values: HrProfileValues, createdAt: IsoDateTime })
    .nullable(),
  canEdit: z.boolean(),
  versions: z.array(HrProfileVersion).max(20),
});
export type HrProfileView = z.infer<typeof HrProfileView>;

/**
 * `PUT /hr/me/profile` and `PUT /hr/people/:id/profile`: the whole set of values (validated by `parseProfileValues`).
 * `baseVersionId` is the view's `currentVersionId` the form was loaded from (null: none yet). When given and no longer
 * the current version, the save answers 409 `profile_changed`, so a stale form never erases newer values (review WR-04).
 */
export const HrProfilePut = z.strictObject({
  values: HrProfileValues,
  baseVersionId: Id.nullable().optional(),
});
export type HrProfilePut = z.infer<typeof HrProfilePut>;
