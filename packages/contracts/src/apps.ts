import { z } from "zod";
import { Id } from "./common";

/**
 * Mini apps made by talking (ADR-0173): one HTML document plus the collections it declares. The API parses the strict
 * schemas. Clients read answers with the loose ones at the end, so a newer server never blanks an older client.
 */

const KiB = 1024;
const MiB = 1024 * KiB;
export const APP_LIMITS = Object.freeze({
  perOrganization: 1000,
  sourceBytes: 512 * KiB,
  versions: 200,
  collections: 20,
  fields: 40,
  choices: 64,
  rowBytes: 64 * KiB,
  rows: 50_000,
  dataBytes: 256 * MiB,
  pageRows: 200,
  offset: 50_000,
  filters: 10,
  sorts: 3,
  groups: 200,
  textChars: 1000,
  longTextChars: 20_000,
  jsonBytes: 32 * KiB,
  problems: 10,
  restoreDays: 30,
  frameTokenSeconds: 120,
  /** People, teams and the company an app is shared with. */
  shares: 100,
  /** Files on one row's field, bytes of one file and of all files of an app. */
  rowFiles: 10,
  fileBytes: 25 * MiB,
  filesBytes: 2 * 1024 * MiB,
  /** Connected services an app uses, tools of each and bytes of one call's arguments. */
  services: 5,
  serviceTools: 20,
  serviceArgumentsBytes: 32 * KiB,
  /** Per person and app. */
  serviceCallsPerMinute: 60,
  readsPerMinute: 600,
  writesPerMinute: 240,
});

export const APP_ROLES = ["owner", "edit", "use", "view"] as const;
export const AppRole = z.enum(APP_ROLES);
export type AppRole = z.infer<typeof AppRole>;
export const canEditApp = (role: string | null | undefined) => role === "owner" || role === "edit";

/** Who reads, changes and adds rows. A collection only its author sees can never be opened to more people. */
export const AppSees = z.enum(["everyone", "author_and_editors", "author"]);
export type AppSees = z.infer<typeof AppSees>;
export const AppChanges = z.enum(["everyone", "author_and_editors", "author", "editors"]);
export type AppChanges = z.infer<typeof AppChanges>;
export const AppAdds = z.enum(["everyone", "editors"]);
export type AppAdds = z.infer<typeof AppAdds>;

export const APP_FIELD_TYPES = [
  "text",
  "long_text",
  "number",
  "boolean",
  "date",
  "datetime",
  "choice",
  "choices",
  "person",
  "link",
  "json",
  "files",
] as const;
export const AppFieldType = z.enum(APP_FIELD_TYPES);
export type AppFieldType = z.infer<typeof AppFieldType>;

/** Names every row already carries. A field cannot take them. */
export const APP_ROW_KEYS = ["id", "author", "version", "created_at", "updated_at", "work"] as const;
const SORTABLE_ROW_KEYS = ["created_at", "updated_at", "author"] as const;

export const AppKey = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,39}$/, "use lowercase letters, numbers and _ and start with a letter");
const Label = z.string().trim().min(1).max(80);

export const AppField = z
  .strictObject({
    key: AppKey,
    label: Label,
    type: AppFieldType,
    required: z.boolean().default(false),
    choices: z.array(z.string().trim().min(1).max(80)).max(APP_LIMITS.choices).optional(),
  })
  .superRefine((f, ctx) => {
    if ((APP_ROW_KEYS as readonly string[]).includes(f.key))
      ctx.addIssue({ code: "custom", path: ["key"], message: `"${f.key}" already exists on every row` });
    const listed = f.type === "choice" || f.type === "choices";
    if (listed && !f.choices?.length)
      ctx.addIssue({ code: "custom", path: ["choices"], message: "list the choices" });
    if (!listed && f.choices)
      ctx.addIssue({ code: "custom", path: ["choices"], message: "only choice and choices take a list" });
    if (f.choices && new Set(f.choices).size !== f.choices.length)
      ctx.addIssue({ code: "custom", path: ["choices"], message: "a choice is repeated" });
  });
export type AppField = z.infer<typeof AppField>;

function unique(items: readonly { key: string }[]) {
  return new Set(items.map((i) => i.key)).size === items.length;
}

export const AppCollection = z.strictObject({
  key: AppKey,
  label: Label,
  sees: AppSees.default("everyone"),
  changes: AppChanges.default("everyone"),
  adds: AppAdds.default("everyone"),
  fields: z.array(AppField).min(1).max(APP_LIMITS.fields).refine(unique, "two fields have the same key"),
});
export type AppCollection = z.infer<typeof AppCollection>;
export const AppCollections = z
  .array(AppCollection)
  .max(APP_LIMITS.collections)
  .refine(unique, "two collections have the same key");
export type AppCollections = z.infer<typeof AppCollections>;

/** A tool of a service, by the service's own name for it. */
export const AppServiceTool = z.string().min(1).max(200);
const serviceTools = z
  .array(AppServiceTool)
  .min(1)
  .max(APP_LIMITS.serviceTools)
  .refine((tools) => new Set(tools).size === tools.length, "a tool is repeated");
/** A connected service the page may use, each person with their own account. `service`: its name or id. */
export const AppServiceInput = z.strictObject({
  key: AppKey,
  service: z.string().trim().min(1).max(200),
  tools: serviceTools,
});
export type AppServiceInput = z.infer<typeof AppServiceInput>;
/** As a version stores it. */
export const AppService = z.object({ key: AppKey, serverId: Id, tools: serviceTools });
export type AppService = z.infer<typeof AppService>;
export const AppServices = z.array(AppService).max(APP_LIMITS.services);

export const AppName = z.string().trim().min(1).max(60);
/** One emoji. */
export const AppIcon = z
  .string()
  .trim()
  .max(16)
  .regex(
    /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator})(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Modifier}|\u200d|\ufe0f)*$/u,
    "use one emoji",
  );
export const AppDescription = z.string().trim().max(300);
export const AppNote = z.string().trim().max(300);

export const AppSource = z
  .string()
  .min(1)
  .refine((s) => s.isWellFormed() && new TextEncoder().encode(s).byteLength <= APP_LIMITS.sourceBytes, {
    message: "the page is larger than 512 KB",
  });

export const AppDraft = z.strictObject({
  name: AppName,
  icon: AppIcon.optional(),
  description: AppDescription.default(""),
  html: AppSource,
  collections: AppCollections,
  /** Left out on a new version: the ones it had. */
  services: z
    .array(AppServiceInput)
    .max(APP_LIMITS.services)
    .refine(unique, "two services have the same key")
    .optional(),
  /** What changed, in the person's words. */
  note: AppNote.default(""),
});
export type AppDraft = z.infer<typeof AppDraft>;

// ---------------------------------------------------------------- rows

export type AppValue = string | number | boolean | string[] | null | { [key: string]: unknown } | unknown[];
export type AppValues = Record<string, AppValue>;
export const AppValuesInput = z.record(z.string().max(40), z.json());
export type AppValuesInput = z.infer<typeof AppValuesInput>;

const DATE = z.iso.date();
const DATETIME = z.iso.datetime({ offset: true });
const HTTP = z.url({ protocol: /^https?$/ }).max(2000);

/** What is wrong with one value, in words an agent or a person can act on, or null. */
export function appValueProblem(field: AppField, value: unknown): string | null {
  const says = (need: string) => `"${field.key}" ${need}`;
  switch (field.type) {
    case "text":
      return typeof value === "string" && value.isWellFormed() && value.length <= APP_LIMITS.textChars
        ? null
        : says(`takes text of up to ${APP_LIMITS.textChars} characters`);
    case "long_text":
      return typeof value === "string" && value.isWellFormed() && value.length <= APP_LIMITS.longTextChars
        ? null
        : says(`takes text of up to ${APP_LIMITS.longTextChars} characters`);
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? null : says("takes a number");
    case "boolean":
      return typeof value === "boolean" ? null : says("takes true or false");
    case "date":
      return DATE.safeParse(value).success ? null : says("takes a date such as 2027-01-31");
    case "datetime":
      return DATETIME.safeParse(value).success ? null : says("takes a time such as 2027-01-31T09:30:00Z");
    case "choice":
      return typeof value === "string" && field.choices?.includes(value)
        ? null
        : says(`takes one of: ${field.choices?.join(", ")}`);
    case "choices":
      return Array.isArray(value) &&
        value.length <= APP_LIMITS.choices &&
        new Set(value).size === value.length &&
        value.every((v) => typeof v === "string" && field.choices?.includes(v))
        ? null
        : says(`takes a list with any of: ${field.choices?.join(", ")}`);
    case "person":
      return Id.safeParse(value).success ? null : says("takes the id of a person");
    case "link":
      return HTTP.safeParse(value).success ? null : says("takes an http or https address");
    case "json":
      return value !== null &&
        typeof value === "object" &&
        new TextEncoder().encode(JSON.stringify(value)).byteLength <= APP_LIMITS.jsonBytes
        ? null
        : says("takes an object or a list of up to 32 KB");
    case "files":
      return Array.isArray(value) &&
        value.length <= APP_LIMITS.rowFiles &&
        new Set(value).size === value.length &&
        value.every((v) => Id.safeParse(v).success)
        ? null
        : says(`takes a list of up to ${APP_LIMITS.rowFiles} files`);
  }
}

function blank(value: unknown) {
  return (
    value === null ||
    value === undefined ||
    (typeof value === "string" && value.trim() === "") ||
    (Array.isArray(value) && value.length === 0)
  );
}

/**
 * Check a write against the current fields. `before` is the stored row on a change. Values of fields the app no longer
 * declares stay stored, so going back to an older version finds them.
 */
export function checkAppValues(
  collection: AppCollection,
  input: AppValuesInput,
  before: AppValues = {},
): { ok: true; values: AppValues } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  const values: AppValues = { ...before };
  const fields = new Map(collection.fields.map((f) => [f.key, f]));
  for (const [key, value] of Object.entries(input)) {
    const field = fields.get(key);
    if (!field) {
      problems.push(
        `"${key}" is not a field of ${collection.key}. Its fields are: ${[...fields.keys()].join(", ")}`,
      );
      continue;
    }
    if (value === null || (value === "" && field.type !== "text" && field.type !== "long_text")) {
      delete values[key];
      continue;
    }
    const problem = appValueProblem(field, value);
    if (problem) problems.push(problem);
    // One spelling of a moment, so text order is time order.
    else
      values[key] = field.type === "datetime" ? new Date(value as string).toISOString() : (value as AppValue);
  }
  for (const field of collection.fields)
    if (
      field.required &&
      (Object.keys(before).length === 0 || field.key in input) &&
      blank(values[field.key])
    )
      problems.push(`"${field.key}" is required`);
  return problems.length ? { ok: false, problems } : { ok: true, values };
}

/** The stored row as the current version reads it: a value that no longer fits its field is left out. */
export function readAppValues(collection: AppCollection, stored: Record<string, unknown>): AppValues {
  const out: AppValues = {};
  for (const field of collection.fields) {
    const value = stored[field.key];
    if (value !== undefined && value !== null && !appValueProblem(field, value))
      out[field.key] = value as AppValue;
  }
  return out;
}

// ---------------------------------------------------------------- queries

export const APP_FILTER_OPS = [
  "eq",
  "ne",
  "lt",
  "lte",
  "gt",
  "gte",
  "in",
  "contains",
  "empty",
  "not_empty",
] as const;
export const AppFilter = z.strictObject({
  field: z.string().max(40),
  op: z.enum(APP_FILTER_OPS),
  value: z
    .union([
      z.string().max(1000),
      z.number(),
      z.boolean(),
      z.array(z.union([z.string().max(200), z.number()])).max(64),
    ])
    .optional(),
});
export type AppFilter = z.infer<typeof AppFilter>;
const where = z.array(AppFilter).max(APP_LIMITS.filters).default([]);
const search = z.string().trim().max(200).optional();

export const AppQuery = z.strictObject({
  collection: AppKey,
  where,
  search,
  sort: z
    .array(z.strictObject({ field: z.string().max(40), dir: z.enum(["asc", "desc"]).default("asc") }))
    .max(APP_LIMITS.sorts)
    .default([]),
  limit: z.number().int().min(1).max(APP_LIMITS.pageRows).default(100),
  offset: z.number().int().min(0).max(APP_LIMITS.offset).default(0),
});
export type AppQuery = z.infer<typeof AppQuery>;

export const AppSummaryQuery = z.strictObject({
  collection: AppKey,
  where,
  search,
  by: z.string().max(40).optional(),
  sum: z.string().max(40).optional(),
});
export type AppSummaryQuery = z.infer<typeof AppSummaryQuery>;

/** Problems of a query against the current fields. Unknown names never reach SQL. */
export function appQueryProblems(collection: AppCollection, query: AppQuery | AppSummaryQuery): string[] {
  const fields = new Map(collection.fields.map((f) => [f.key, f]));
  const known = (key: string) => fields.has(key) || (SORTABLE_ROW_KEYS as readonly string[]).includes(key);
  const problems: string[] = [];
  const missing = (key: string) => problems.push(`"${key}" is not a field of ${collection.key}`);
  const files = (key: string) => fields.get(key)?.type === "files";
  const unordered = (key: string) => {
    if (!known(key)) missing(key);
    else if (files(key)) problems.push(`"${key}" holds files, so rows cannot be sorted or grouped by it`);
  };
  for (const f of query.where) {
    if (!known(f.field)) missing(f.field);
    const alone = f.op === "empty" || f.op === "not_empty";
    if (files(f.field) && !alone) problems.push(`"${f.field}" holds files: use "empty" or "not_empty"`);
    else if (alone !== (f.value === undefined))
      problems.push(alone ? `"${f.op}" takes no value` : `"${f.op}" needs a value`);
    else if ((f.op === "in") !== Array.isArray(f.value) && !alone)
      problems.push(f.op === "in" ? '"in" needs a list' : `"${f.op}" takes one value`);
  }
  if ("sort" in query) for (const s of query.sort) unordered(s.field);
  if ("by" in query && query.by) unordered(query.by);
  if ("sum" in query && query.sum && fields.get(query.sum)?.type !== "number")
    problems.push(`"${query.sum}" is not a number field`);
  return problems;
}

// ---------------------------------------------------------------- requests

export const AppRowCreate = z.strictObject({
  collection: AppKey,
  /** Made by the caller, so a repeated request adds one row. */
  id: Id.optional(),
  values: AppValuesInput,
});
export type AppRowCreate = z.infer<typeof AppRowCreate>;
export const AppRowUpdate = z.strictObject({ version: z.number().int().positive(), values: AppValuesInput });
export type AppRowUpdate = z.infer<typeof AppRowUpdate>;
export const AppRowRemove = z.strictObject({ version: z.number().int().positive() });
export const AppRename = z
  .strictObject({
    name: AppName.optional(),
    icon: AppIcon.optional(),
    description: AppDescription.optional(),
  })
  .refine((v) => Object.keys(v).length > 0, "nothing to change");
export const AppProblemReport = z.strictObject({
  versionId: Id,
  message: z.string().trim().min(1).max(500),
  line: z.number().int().positive().max(100_000).optional(),
});

/** Who an app can be shared with. `company` needs an administrator. */
export const APP_SHARE_KINDS = ["person", "team", "company"] as const;
export const AppShareKind = z.enum(APP_SHARE_KINDS);
export type AppShareKind = z.infer<typeof AppShareKind>;
export const AppShareRole = z.enum(["view", "use", "edit"]);
export type AppShareRole = z.infer<typeof AppShareRole>;
export const AppShareInput = z
  .strictObject({ kind: AppShareKind, id: Id.optional(), role: AppShareRole })
  .refine((s) => (s.kind === "company") === (s.id === undefined), "a person or a team needs its id")
  .refine(
    (s) => s.kind !== "company" || s.role !== "edit",
    "the whole company cannot be given the right to edit",
  );
export type AppShareInput = z.infer<typeof AppShareInput>;
export const AppSharesPut = z.strictObject({ shares: z.array(AppShareInput).min(1).max(50) });
export const AppUnshare = z
  .strictObject({ kind: AppShareKind, id: Id.optional() })
  .refine((s) => (s.kind === "company") === (s.id === undefined), "a person or a team needs its id");
export type AppUnshare = z.infer<typeof AppUnshare>;
/** `POST /apps/:appId/files`: the bytes are the body, as `application/octet-stream`. */
export const AppFileUpload = z.strictObject({ name: z.string().trim().min(1).max(255) });
export const AppTransfer = z.strictObject({ userId: Id });

/** What the person allows after seeing it: these tools of this version, with this account of theirs. */
export const AppServiceAllow = z.strictObject({ versionId: Id, accountId: Id, tools: serviceTools });
export type AppServiceAllow = z.infer<typeof AppServiceAllow>;
export const AppServiceCall = z.strictObject({
  tool: AppServiceTool,
  arguments: z
    .record(z.string().max(200), z.json())
    .refine(
      (v) => new TextEncoder().encode(JSON.stringify(v)).byteLength <= APP_LIMITS.serviceArgumentsBytes,
      "this sends more than 32 KB",
    )
    .default({}),
  /** What `confirm` said, after the person saw exactly this call and pressed yes. */
  confirm: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});
export type AppServiceCall = z.infer<typeof AppServiceCall>;

// ---------------------------------------------------------------- answers (tolerant: clients strip what they do not know)

export const AppPerson = z.object({
  id: z.string(),
  name: z.string(),
  avatarUrl: z.string().nullable().default(null),
});
export type AppPerson = z.infer<typeof AppPerson>;

export const AppCard = z.object({
  id: Id,
  name: z.string(),
  icon: z.string(),
  description: z.string(),
  owner: AppPerson.nullable(),
  /** Null: an administrator who has not been given the app. */
  role: z.string().nullable(),
  /** `private`, `people` or `company`. */
  reach: z.string(),
  rows: z.number(),
  updatedAt: z.string(),
  /** Its owner left the company; an administrator can give it to somebody who already uses it. */
  ownerLeft: z.boolean().default(false),
  /** Set only in the list of deleted apps, which their owner can bring back for a while. */
  deletedAt: z.string().nullable().default(null),
});
export type AppCard = z.infer<typeof AppCard>;
export const AppListQuery = z.object({ deleted: z.enum(["true", "false"]).default("false") });
export const AppList = z.object({ apps: z.array(AppCard), canCreate: z.boolean() });
export type AppList = z.infer<typeof AppList>;

export const AppVersionInfo = z.object({
  id: Id,
  number: z.number(),
  note: z.string(),
  author: AppPerson.nullable(),
  /** `person`, `agent` or `work_zone`. */
  madeBy: z.string(),
  createdAt: z.string(),
  current: z.boolean(),
});
export type AppVersionInfo = z.infer<typeof AppVersionInfo>;
export const AppVersions = z.object({ versions: z.array(AppVersionInfo) });

export const AppDetail = z.object({
  app: AppCard,
  version: AppVersionInfo,
  collections: z.array(z.object({ key: z.string(), label: z.string() })),
  /** The services its page may ask for. */
  services: z.array(z.object({ key: z.string(), name: z.string() })).default([]),
});
export type AppDetail = z.infer<typeof AppDetail>;

/** The one address an app's page is served from; its token is its only credential (ADR-0173). */
export const APP_FRAME_PATH = "/api/v1/apps/frame";

export const AppOpened = z.object({
  url: z.string(),
  versionId: Id,
  me: AppPerson,
  role: z.string(),
  /** Passed to the frame unchanged. */
  collections: z.array(z.record(z.string(), z.unknown())),
});
export type AppOpened = z.infer<typeof AppOpened>;

export const AppRow = z.object({
  id: Id,
  version: z.number(),
  values: z.record(z.string(), z.unknown()),
  author: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  canChange: z.boolean(),
  /** What a review does about it (ADR-0186): `state` (`APP_WORK_STATES`) and `session`, null for whoever may not open it. */
  work: z.record(z.string(), z.unknown()).nullable().default(null),
});
export type AppRow = z.infer<typeof AppRow>;
export const AppFile = z.object({
  id: Id,
  name: z.string(),
  type: z.string(),
  size: z.number(),
  /** Has a preview picture. */
  image: z.boolean(),
  width: z.number().nullable().default(null),
  height: z.number().nullable().default(null),
});
export type AppFile = z.infer<typeof AppFile>;
export const AppRowPage = z.object({
  rows: z.array(AppRow),
  total: z.number(),
  people: z.array(AppPerson),
  /** The files the rows name. */
  files: z.array(AppFile).default([]),
});
export type AppRowPage = z.infer<typeof AppRowPage>;
export const AppRowReply = z.object({ row: AppRow, files: z.array(AppFile).default([]) });
export const AppSummary = z.object({
  groups: z.array(z.object({ key: z.unknown(), count: z.number(), sum: z.number().nullable() })),
});
export type AppSummary = z.infer<typeof AppSummary>;

export const AppShareView = z.object({
  /** `person`, `team` or `company`. */
  kind: z.string(),
  id: Id.nullable(),
  name: z.string(),
  avatarUrl: z.string().nullable().default(null),
  /** Of a team. */
  members: z.number().nullable().default(null),
  role: z.string(),
  /** Waits for an administrator; nobody has it yet. */
  waiting: z.boolean().default(false),
});
export type AppShareView = z.infer<typeof AppShareView>;
export const AppShares = z.object({
  shares: z.array(AppShareView),
  /** The person may add people and teams. Anyone who sees this may remove, except where the API refuses. */
  canShare: z.boolean(),
  /** Sharing with the company takes effect at once: the person is an administrator. */
  companyNow: z.boolean(),
  /** People an app can be given to: those who have it already. */
  canTransfer: z.boolean(),
  /** Teams the person belongs to. */
  teams: z.array(z.object({ id: Id, name: z.string(), members: z.number() })),
});
export type AppShares = z.infer<typeof AppShares>;
export const AppPeople = z.object({ people: z.array(AppPerson) });

export const AppServiceAccount = z.object({
  id: Id,
  label: z.string(),
  /** Whose it is: `own`, `shared` with this person, or the `company`'s. */
  kind: z.string(),
  usable: z.boolean(),
});
export const AppServiceView = z.object({
  key: z.string(),
  name: z.string(),
  /** Only the tools this person may use. None: the service is not available to them. */
  tools: z.array(z.object({ name: z.string(), title: z.string(), changes: z.boolean() })),
  accounts: z.array(AppServiceAccount),
  /** The account they allowed. */
  allowed: z.object({ accountId: Id, label: z.string() }).nullable(),
  /** The app asks for more than they allowed, or somebody new changed its page since. It waits for them. */
  asksAgain: z.boolean().default(false),
});
export type AppServiceView = z.infer<typeof AppServiceView>;
export const AppServiceViews = z.object({
  versionId: Id,
  /** The other people who wrote its page, whose word an allowance takes. */
  writtenBy: z.array(z.string()),
  services: z.array(AppServiceView),
});
export type AppServiceViews = z.infer<typeof AppServiceViews>;

/** `status`: `ok`, `allow` (ask the person first), `confirm` (show them this call first) or `refused`. */
export const AppServiceReply = z.object({
  status: z.string(),
  /** Of `ok`: what the service said, cut at `truncated`. */
  text: z.string().default(""),
  truncated: z.boolean().default(false),
  isError: z.boolean().default(false),
  /** Of `refused`. */
  code: z.string().nullable().default(null),
  message: z.string().default(""),
  /** Of `confirm`. */
  confirm: z
    .object({
      hash: z.string(),
      service: z.string(),
      action: z.string(),
      account: z.string(),
      /** What is sent, for people. `cut`: `json` has all of it. */
      fields: z.array(z.object({ label: z.string(), value: z.string() })),
      cut: z.boolean(),
      notices: z.object({ hiddenCharacters: z.boolean(), maskedSecret: z.boolean() }),
      json: z.string(),
    })
    .nullable()
    .default(null),
});
export type AppServiceReply = z.infer<typeof AppServiceReply>;

/** Ephemeral, on `app:<id>` and, for collections not everyone sees, on `user:<id>`. No values and no authors. */
export const AppChangedEvent = z.object({
  appId: Id,
  /** Keys of the collections whose rows changed. */
  collections: z.array(z.string()).default([]),
  /** The app itself changed: its page, name or who has it. */
  app: z.boolean().default(false),
});
export type AppChangedEvent = z.infer<typeof AppChangedEvent>;
