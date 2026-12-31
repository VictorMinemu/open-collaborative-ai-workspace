/**
 * Agent Channel ABI v1. This independently shipped plugin mirrors the closed
 * Mini app inputs, field guards and limits in @ocw/contracts. Only the API
 * compiles, checks recipients, grants access or applies a change. Wire and
 * refusal parity are exercised in plugin-contract.test.ts.
 */
import { z } from "zod";
import { MINI_APP_TOOL_NAMES } from "./turn-scoped-tools.js";

export { MINI_APP_TOOL_NAMES };
export const MINI_APP_TOOL_FLAGS = {
  ocw_app_draft: { untrustedOutput: false, sideEffecting: true },
  ocw_app_query: { untrustedOutput: true, sideEffecting: false },
  ocw_app_change: { untrustedOutput: false, sideEffecting: true },
} as const satisfies Record<
  (typeof MINI_APP_TOOL_NAMES)[number],
  { untrustedOutput: boolean; sideEffecting: boolean }
>;
const Id = z.uuid();
interface SecretRule {
  id: string;
  source: string;
  flags: string;
  replace: string | ((m: string, ...g: string[]) => string);
}
const rule = (id: string, re: RegExp, replace: SecretRule["replace"]): SecretRule =>
  Object.freeze({ id, source: re.source, flags: re.flags, replace });

/** Applied in this order: an earlier rule's placeholder is never re-matched by a later one. */
const SECRET_RULES: readonly SecretRule[] = Object.freeze([
  // PEM blocks (also a block truncated before its END line).
  rule(
    "pem-block",
    /-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/g,
    "[REDACTED:pem-block]",
  ),
  rule("anthropic-key", /\bsk-ant-[A-Za-z0-9_-]{8,}/g, "[REDACTED:anthropic-key]"),
  rule("api-key", /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g, "[REDACTED:api-key]"),
  rule("github-token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, "[REDACTED:github-token]"),
  rule("github-pat", /\bgithub_pat_[A-Za-z0-9_]{20,}/g, "[REDACTED:github-token]"),
  rule("gitlab-token", /\bglpat-[A-Za-z0-9_-]{20,}/g, "[REDACTED:gitlab-token]"),
  rule("slack-token", /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, "[REDACTED:slack-token]"),
  rule("google-key", /\bAIza[0-9A-Za-z_-]{35}\b/g, "[REDACTED:google-key]"),
  rule("aws-access-key", /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g, "[REDACTED:aws-access-key]"),
  rule(
    "aws-secret",
    /(aws_secret_access_key|aws_session_token)(\s*[=:]\s*["']?)[A-Za-z0-9/+=]{16,}/gi,
    (_m, key, sep) => `${key}${sep}[REDACTED]`,
  ),
  rule("auth-header", /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, (_m, scheme) => `${scheme} [REDACTED]`),
  // JWTs. Only the first `eyJ` of a run may start a match: a later start in the same run has a shorter first segment and
  // needs the same `.` after the run, so it can only fail where the first one failed.
  rule(
    "jwt",
    /\b(?<!\beyJ[A-Za-z0-9_-]*?)eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
    "[REDACTED:jwt]",
  ),
  // Credentials embedded in URLs: https://user:secret@host. The scheme always runs to the end of its `[a-z0-9+.-]` run,
  // so only the run's first word-start letter may start a match (the lookbehind skips the later ones).
  rule(
    "url-credentials",
    /\b(?=[a-z])(?<!(?:^|\W)[a-z][a-z0-9+.-]*?)([a-z][a-z0-9+.-]*:\/\/)([^\s/:@"]+):([^\s/@"]+)@/gi,
    (_m, scheme, user) => `${scheme}${user}:[REDACTED]@`,
  ),
  // Env-style assignments of secret-looking variables: FOO_API_KEY=..., DB_PASSWORD="..."
  // (`=` only, so code such as `API_KEY: z.string()` stays readable in diffs). The name is the whole `[A-Z0-9_]` run
  // containing a keyword: the lookahead finds the keyword, then the run is taken once.
  rule(
    "env-assignment",
    /\b(?=[A-Z0-9_]*?(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY))([A-Z0-9_]+)(\s*=\s*["']?)(?!\[REDACTED)[^\s"']{6,}/g,
    (_m, key, sep) => `${key}${sep}[REDACTED]`,
  ),
]);

/** Redact API keys, tokens and private key material. Idempotent. The algorithm `redact()` always used. */
function redactSecrets(text: string): string {
  if (!text) return text;
  let out = text;
  for (const { source, flags, replace } of SECRET_RULES) {
    const re = new RegExp(source, flags);
    out = typeof replace === "string" ? out.replace(re, replace) : out.replace(re, replace);
  }
  return out;
}
const KiB = 1024;
const limits = Object.freeze({
  sourceBytes: 256 * KiB,
  manifestBytes: 64 * KiB,
  collections: 16,
  fields: 32,
  boards: 8,
  choices: 64,
  rowBytes: 32 * KiB,
  pageRows: 50,
  resultBytes: 256 * KiB,
  predicates: 8,
  requestBytes: 64 * KiB,
});
const utf8 = new TextEncoder();
function miniAppBytes(value: string): number {
  return utf8.encode(value).byteLength;
}
/** Bound an untrusted structured clone before nested schema parsing. Covers cycles, getters and unknown prototypes. */
function miniAppFits(input: unknown, max: number): boolean {
  let remaining = max;
  const check = (value: unknown, depth: number): boolean => {
    if (--remaining < 0 || depth > 24) return false;
    if (typeof value === "string") {
      if (value.length > remaining || !value.isWellFormed()) return false;
      remaining -= value.length;
      return true;
    }
    if (value === null || typeof value === "boolean") return true;
    if (typeof value === "number") return Number.isFinite(value);
    if (typeof value !== "object") return false;
    if (Array.isArray(value)) {
      if (
        Object.getPrototypeOf(value) !== Array.prototype ||
        value.length > remaining ||
        Reflect.ownKeys(value).length !== value.length + 1
      )
        return false;
      for (let i = 0; i < value.length; i++) {
        const item = Object.getOwnPropertyDescriptor(value, i);
        if (!item?.enumerable || !("value" in item) || !check(item.value, depth + 1)) return false;
      }
      return true;
    }
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
      return false;
    for (const name of Reflect.ownKeys(value)) {
      if (typeof name !== "string") return false;
      if (name === "__proto__" || name === "constructor" || name === "prototype" || !check(name, depth + 1))
        return false;
      const prop = Object.getOwnPropertyDescriptor(value, name);
      if (!prop?.enumerable || !("value" in prop) || !check(prop.value, depth + 1)) return false;
    }
    return true;
  };
  try {
    return check(input, 0) && miniAppBytes(JSON.stringify(input)) <= max;
  } catch {
    return false;
  }
}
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
export const MiniAppHandle = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const MiniAppScope = z.strictObject({
  appId: Id,
  releaseId: Id,
  digest: MiniAppDigest,
  generation: z.int().positive(),
});
export type MiniAppScope = z.infer<typeof MiniAppScope>;
export const MiniAppFields = z.array(MiniAppKey).min(1).max(limits.fields).refine(miniAppUnique);
export const MiniAppPredicate = z.union([
  z.strictObject({ field: MiniAppKey, op: z.enum(["eq", "lt", "gt", "lte", "gte"]), value: MiniAppValue }),
  z.strictObject({
    field: MiniAppKey,
    op: z.literal("month"),
    value: z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])$/),
  }),
  z.strictObject({ field: MiniAppKey, op: z.literal("missing") }),
]);
export const MiniAppQuery = z.strictObject({
  fields: MiniAppFields.optional(),
  where: z.array(MiniAppPredicate).max(limits.predicates).optional(),
  sort: z.strictObject({ field: MiniAppKey, direction: z.enum(["asc", "desc"]) }).optional(),
  limit: z.int().min(1).max(limits.pageRows).optional(),
  cursor: MiniAppHandle.optional(),
  count: z.boolean().optional(),
});
export type MiniAppQuery = z.infer<typeof MiniAppQuery>;
const alias = { alias: MiniAppKey };
const existing = { ...alias, id: Id, version: z.int().positive() };
export const MiniAppRead = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("ocw.db.get"), ...alias, id: Id, fields: MiniAppFields.optional() }),
  z.strictObject({ op: z.literal("ocw.db.query"), ...alias, query: MiniAppQuery }),
]);
export type MiniAppRead = z.infer<typeof MiniAppRead>;
export const MiniAppChange = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("ocw.db.create"), ...alias, values: MiniAppValues }),
  z
    .strictObject({
      op: z.literal("ocw.db.update"),
      ...existing,
      values: MiniAppValues,
      unset: z.array(MiniAppKey).max(limits.fields),
    })
    .refine(
      (v) =>
        Object.keys(v.values).length + v.unset.length > 0 &&
        miniAppUnique([...Object.keys(v.values), ...v.unset]),
    ),
  z.strictObject({ op: z.literal("ocw.db.delete"), ...existing }),
]);
export type MiniAppChange = z.infer<typeof MiniAppChange>;
export const MiniAppRow = z.strictObject({
  id: Id,
  version: z.int().positive(),
  values: MiniAppValues,
  editable: z.boolean(),
  own: z.boolean(),
  untrusted: z.literal(true),
});
export type MiniAppRow = z.infer<typeof MiniAppRow>;
export const MiniAppPage = z.strictObject({
  kind: z.literal("page"),
  rows: z.array(MiniAppRow).max(limits.pageRows),
  count: z.int().nonnegative().optional(),
  cursor: MiniAppHandle.optional(),
});
export type MiniAppPage = z.infer<typeof MiniAppPage>;
export const MiniAppReceipt = z.strictObject({
  kind: z.literal("saved"),
  id: Id,
  version: z.int().positive(),
});
export type MiniAppReceipt = z.infer<typeof MiniAppReceipt>;
const draftInput = { requestId: Id, manifest: MiniAppManifest, base: MiniAppScope.optional() };
export const MiniAppDraftRequest = z.union([
  z.strictObject({
    ...draftInput,
    source: z
      .string()
      .min(1)
      .max(limits.sourceBytes)
      .refine((value) => value.isWellFormed() && miniAppBytes(value) <= limits.sourceBytes),
  }),
  z.strictObject({ ...draftInput, attachmentId: Id }),
]);
export type MiniAppDraftRequest = z.infer<typeof MiniAppDraftRequest>;
// The cell adds the event. The server binds the author and derives the draft request ID.
// A reference can only point to the exact reviewed generation. It cannot carry draft bytes.
const draft = { eventId: Id, kind: z.literal("draft") };
export const AgentChannelMiniAppDraft = z.union([
  MiniAppDraftRequest.options[0].omit({ requestId: true }).extend(draft),
  MiniAppDraftRequest.options[1].omit({ requestId: true }).extend(draft),
  z.strictObject({ eventId: Id, kind: z.literal("reference"), scope: MiniAppScope }),
]);
export type AgentChannelMiniAppDraft = z.infer<typeof AgentChannelMiniAppDraft>;

const bounded = z.unknown().refine((value) => miniAppFits(value, limits.requestBytes));
const request = { eventId: Id, scope: MiniAppScope };
export const AgentChannelMiniAppQuery = bounded.pipe(z.strictObject({ ...request, call: MiniAppRead }));
export type AgentChannelMiniAppQuery = z.infer<typeof AgentChannelMiniAppQuery>;
export const AgentChannelMiniAppChange = bounded.pipe(
  z.strictObject({
    ...request,
    call: MiniAppChange,
    toolCallId: z.string().min(1).max(200).optional(),
  }),
);
export type AgentChannelMiniAppChange = z.infer<typeof AgentChannelMiniAppChange>;

export const MINI_APP_REFUSAL_CODES = [
  "app_unavailable",
  "app_limit",
  "app_invalid",
  "app_conflict",
  "approval_required",
  "approval_pending",
  "approval_denied",
] as const;
export const MiniAppToolRefusal = z.enum(MINI_APP_REFUSAL_CODES);
export type MiniAppToolRefusal = z.infer<typeof MiniAppToolRefusal>;
export const MINI_APP_SENTENCES: Readonly<Record<MiniAppToolRefusal, string>> = {
  app_unavailable: "This app is unavailable.",
  app_limit: "This mini app has reached a limit.",
  app_invalid: "This mini app contains unsupported content.",
  app_conflict: "The data changed. Review the latest version before trying again.",
  approval_required: "This change needs approval.",
  approval_pending: "This change is waiting for approval.",
  approval_denied: "This change was declined.",
};
const refused = z
  .strictObject({ ok: z.literal(false), code: MiniAppToolRefusal, sentence: z.string().max(256) })
  .refine((r) => r.sentence === MINI_APP_SENTENCES[r.code]);
export function miniAppToolRefused(code: MiniAppToolRefusal) {
  return { ok: false as const, code, sentence: MINI_APP_SENTENCES[code] };
}
const posted = { ok: z.literal(true), messageId: Id, appId: Id };
export const AgentChannelMiniAppDraftResponse = z.union([
  z.strictObject({ ...posted, kind: z.literal("draft"), versionId: Id }),
  z.strictObject({ ...posted, kind: z.literal("reference"), releaseId: Id }),
  refused,
]);
export type AgentChannelMiniAppDraftResponse = z.infer<typeof AgentChannelMiniAppDraftResponse>;
export const AgentChannelMiniAppQueryResponse = z.union([
  z.strictObject({
    ok: z.literal(true),
    page: MiniAppPage.refine((page) => miniAppFits(page, limits.resultBytes)),
  }),
  refused,
]);
export type AgentChannelMiniAppQueryResponse = z.infer<typeof AgentChannelMiniAppQueryResponse>;
export const AgentChannelMiniAppChangeResponse = z.union([
  z.strictObject({ ok: z.literal(true), receipt: MiniAppReceipt }),
  refused,
]);
export type AgentChannelMiniAppChangeResponse = z.infer<typeof AgentChannelMiniAppChangeResponse>;

/** Fields visible to the model. The factory supplies the trusted event and tool call id. */
export const miniAppParameters = {
  ocw_app_draft: z.strictObject({
    kind: z.enum(["draft", "reference"]),
    scope: MiniAppScope.optional(),
    source: MiniAppDraftRequest.options[0].shape.source.optional(),
    attachmentId: Id.optional(),
    manifest: MiniAppManifest.optional(),
    base: MiniAppScope.optional(),
  }),
  ocw_app_query: z.strictObject({ scope: MiniAppScope, call: MiniAppRead }),
  ocw_app_change: z.strictObject({ scope: MiniAppScope, call: MiniAppChange }),
};
