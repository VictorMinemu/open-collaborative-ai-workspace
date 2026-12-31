import { z } from "zod";
import { API_CONNECTOR_LIMITS, ApiBaseUrl, ApiConnectorDefinition, ApiMethod } from "./api-connector";
import { ApiScanWarningCode } from "./api-connector-scan";
import { Id } from "./common";
import { ConnectorSafeName, jsonBytes } from "./connectors";

/** 07.44 D-02. The agent may select operations. Only the person can save them. */
export const API_DRAFT_LIMITS = {
  stagedPerTurn: 6,
  perDay: 30,
  indexCallsPerTurn: 8,
  indexRows: 500,
  indexBytes: 32768,
  areas: 60,
  signIns: 8,
  include: API_CONNECTOR_LIMITS.tools,
  /** Refused attempts and index reads of one turn, together. */
  callsPerTurn: 16,
  droppedListed: 40,
  specBytes: 16777216,
  specMs: 20000,
  /** A document split over files (ADR-0204): how many, from how many hosts, in how many rounds and how long in all. */
  files: 120,
  fileBytes: 2097152,
  fileHosts: 3,
  fileRounds: 5,
  filesAtOnce: 4,
  filesMs: 20000,
  fileMs: 4000,
  fileRetryMs: 500,
  /** Documents held in memory at the same time, in the whole installation. */
  documentsAtOnce: 3,
  draftTtlDays: 14,
} as const;
const draftText = (max: number, min = 1) =>
  z
    .string()
    .min(min)
    .max(max)
    .refine((s) => !/\p{Cc}/u.test(s));
const draftHost = z
  .string()
  .min(1)
  .max(253)
  .refine((s) => s.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label)));
const specUrl = draftText(2048).refine((s) => {
  const url = URL.parse(s);
  return (
    !!url &&
    /^https?:\/\/[^/]/iu.test(s) &&
    !/[#\\\s]/u.test(s) &&
    !url.username &&
    !url.password &&
    !s.split("/")[2]?.includes("@")
  );
});
const operationKey = draftText(600).refine((s) => /^[A-Z]+ \/\S*$/u.test(s));
export const apiOperationKey = (method: string, path: string) =>
  operationKey.parse(method.toUpperCase() + " " + path);
const selection = z
  .strictObject({
    kind: z.literal("openapi"),
    mode: z.literal("include"),
    url: specUrl,
    /** Exact keys, or "all" for every operation of the document (the first `include` of them). */
    include: z.union([z.literal("all"), z.array(operationKey).min(1).max(API_DRAFT_LIMITS.include)]),
    /** Adds to the draft of this request, or to the connection, what it does not have. Nothing it has changes. */
    add: z.literal(true).optional(),
    exclude: z.array(operationKey).max(API_DRAFT_LIMITS.include).optional(),
    /** With "all": only the actions of these areas of the index. */
    areas: z.array(draftText(80)).min(1).max(API_DRAFT_LIMITS.areas).optional(),
    /** How the key travels, from the documentation, when the document does not say it. */
    auth: z.record(z.string(), z.unknown()).optional(),
    /** The service's own address, when it is not the one in the document (self-hosted). The person confirms it. */
    baseUrl: ApiBaseUrl.optional(),
    /** Constant headers the documentation asks for and the document does not fix (an API version). */
    headers: z.record(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u), draftText(256)).optional(),
    names: z.record(operationKey, z.string().regex(/^[a-z][a-z0-9_]{0,47}$/u)).optional(),
    descriptions: z.record(operationKey, draftText(1024)).optional(),
    keyCheck: operationKey.optional(),
    title: draftText(120).optional(),
  })
  .refine((v) => {
    // A connection keeps its name and its kind of key.
    if (v.add && (v.auth !== undefined || v.title !== undefined)) return false;
    if (v.include === "all") return true;
    if (v.areas) return false;
    const selected = new Set(v.include);
    return (
      selected.size === v.include.length &&
      (!v.keyCheck || selected.has(v.keyCheck)) &&
      [...Object.keys(v.names ?? {}), ...Object.keys(v.descriptions ?? {})].every((k) => selected.has(k))
    );
  });
const inlineDefinition = z.unknown().refine((v) => {
  const bytes = jsonBytes(v);
  return bytes > 0 && bytes <= API_CONNECTOR_LIMITS.definitionBytes;
});
export const ApiDraftSource = z.union([
  z.strictObject({
    kind: z.literal("openapi"),
    mode: z.literal("index"),
    url: specUrl,
    filter: draftText(100, 0).optional(),
    /** One of the areas the index named, exactly. */
    area: draftText(80).optional(),
    /** The last operation of the page before: the index goes on from there. */
    after: operationKey.optional(),
  }),
  selection,
  z.strictObject({ kind: z.literal("definition"), definition: inlineDefinition }),
  z.strictObject({ kind: z.literal("current") }),
]);
export type ApiDraftSource = z.infer<typeof ApiDraftSource>;
export const AgentChannelApiDraft = z
  .strictObject({
    eventId: Id,
    agentId: Id,
    request: Id.optional(),
    connector: ConnectorSafeName.optional(),
    source: ApiDraftSource,
    language: z.enum(["en", "es"]).optional(),
  })
  .refine(
    (v) => Boolean(v.request) !== Boolean(v.connector) && (v.source.kind !== "current" || !!v.connector),
  );
export type AgentChannelApiDraft = z.infer<typeof AgentChannelApiDraft>;
export const ApiDraftRefusal = z.enum([
  "request_not_found",
  "not_editor",
  "api_draft_turn_limit",
  "api_draft_daily_limit",
  "api_definition_invalid",
  "api_definition_refused",
  "spec_unreachable",
  "spec_too_large",
  "unsupported_spec",
  "unsupported_auth",
  "address_unknown",
  "spec_invalid",
  "parser_busy",
  "edit_conflict",
  "nothing_new",
  "connection_full",
  "other_service",
  "not_in_turn",
]);
export type ApiDraftRefusal = z.infer<typeof ApiDraftRefusal>;
export const API_DRAFT_REFUSAL_SENTENCES = {
  request_not_found: "Ask the person to start a new connection request.",
  not_editor: "You cannot edit this connection.",
  api_draft_turn_limit: "Wait for the next turn before drafting again.",
  api_draft_daily_limit: "You have reached today's limit for connection drafts.",
  api_definition_invalid: "Correct the listed fields, then draft again in this turn.",
  api_definition_refused: "The draft failed a safety check. Remove secrets and check the service address.",
  spec_unreachable: "The document was unreachable. Ask for its final public address.",
  spec_too_large:
    "The document is too large to read. Look for one per area, or read the service documentation.",
  unsupported_spec: "Ask for an OpenAPI 3 or Swagger 2.0 document, or read the service documentation.",
  unsupported_auth:
    "The document does not say a sign-in this workspace can use. Read how the key is sent in the documentation and pass it as auth.",
  address_unknown:
    "The document does not say the service's address. Pass it as baseUrl. If it runs on the company's own server, ask the person.",
  spec_invalid: "The document is invalid. Ask for a corrected document.",
  parser_busy: "The document reader is busy. Try again later.",
  edit_conflict: "The connection changed. Read the current version and try again.",
  nothing_new: "The connection already has every one of those actions that can be used.",
  connection_full:
    "The connection holds as many actions as one can. Start another connection for this area, or leave some out with a full definition.",
  other_service:
    "The document answers at another address than this connection. If this is the connection's own server, pass its baseUrl. If not, start another connection.",
  not_in_turn: "Drafting a connection is unavailable on this turn.",
} as const satisfies Record<ApiDraftRefusal, string>;
export const ApiOperation = z.strictObject({
  key: operationKey,
  summary: draftText(200, 0),
  readOnlyCandidate: z.boolean(),
});
export type ApiOperation = z.infer<typeof ApiOperation>;
/** Why one operation of the document was left out (ADR-0194). The rest of the connection stands. */
export const ApiDropReason = z.enum([
  "not_found",
  "external_ref",
  "ref_cycle",
  "schema_unsupported",
  "file_upload",
  "header_parameter",
  "other_sign_in",
  "other_permission",
  "other_address",
  "unsafe_text",
  "too_large",
]);
export type ApiDropReason = z.infer<typeof ApiDropReason>;
export const ApiDropped = z.strictObject({ key: operationKey, reason: ApiDropReason });
export type ApiDropped = z.infer<typeof ApiDropped>;
/** A group of actions as the document names it, with how many it has. */
export const ApiArea = z.strictObject({ name: draftText(80), count: z.int().positive() });
/** A way to sign in the document describes, in its words. The agent knows which key the person has. */
export const ApiSignIn = z.strictObject({
  kind: z.enum(["api_key_header", "api_key_query", "bearer", "basic", "oauth_company_app"]),
  name: draftText(64).optional(),
  note: draftText(200).optional(),
  used: z.literal(true).optional(),
});
export type ApiSignIn = z.infer<typeof ApiSignIn>;
const draftCode = z.string().regex(/^[a-z0-9_]{1,80}$/u);
const draftWarnings = z.array(ApiScanWarningCode).max(256);
export const AgentChannelApiDraftResponse = z.discriminatedUnion("status", [
  z
    .strictObject({
      status: z.literal("index"),
      operations: z.array(ApiOperation).max(API_DRAFT_LIMITS.indexRows),
      total: z.int().nonnegative(),
      truncated: z.boolean(),
      areas: z.array(ApiArea).max(API_DRAFT_LIMITS.areas).optional(),
    })
    .refine((v) => jsonBytes(v) <= API_DRAFT_LIMITS.indexBytes),
  z.strictObject({
    status: z.literal("card_posted"),
    draftId: Id,
    tools: z.int().min(1).max(API_CONNECTOR_LIMITS.tools),
    warnings: draftWarnings,
    /** Where the key will go, so the agent can check it before the person does. */
    host: draftHost.optional(),
    /** The draft names no read to try the key with, though it has one that needs no input: the agent names it. */
    keyUntried: z.literal(true).optional(),
    /** How many operations the document has, and which asked ones were left out. */
    total: z.int().positive().optional(),
    dropped: z.array(ApiDropped).max(API_DRAFT_LIMITS.droppedListed).optional(),
    droppedCount: z.int().nonnegative().optional(),
    /** Of an addition: how many are new, and how many the connection already had. */
    added: z.int().positive().optional(),
    already: z.int().nonnegative().optional(),
    signIns: z.array(ApiSignIn).max(API_DRAFT_LIMITS.signIns).optional(),
  }),
  z.strictObject({ status: z.literal("same_draft"), draftId: Id }),
  z.strictObject({
    status: z.literal("current"),
    // The current version has already been normalized by the writer. Fastify encodes responses
    // in reverse, so validate it without replaying a one-way definition transform.
    definition: z.custom<ApiConnectorDefinition>((value) => ApiConnectorDefinition.safeParse(value).success),
    seq: z.int().positive(),
  }),
  z
    .strictObject({
      status: z.literal("refused"),
      code: ApiDraftRefusal,
      sentence: draftText(300),
      issues: z
        .array(z.strictObject({ path: draftText(512, 0), code: draftCode }))
        .max(64)
        .optional(),
      codes: z.array(draftCode).max(256).optional(),
      redirectHost: draftHost.optional(),
      dropped: z.array(ApiDropped).max(API_DRAFT_LIMITS.droppedListed).optional(),
    })
    .refine((r) => !r.redirectHost || r.code === "spec_unreachable"),
]);
export type AgentChannelApiDraftResponse = z.infer<typeof AgentChannelApiDraftResponse>;

/** The asker sees a review of the stored definition, never a credential or a full request. */
/** Where a request really goes on its host: base path, action path and fixed query. No longer one could be called. */
const sentPath = draftText(API_CONNECTOR_LIMITS.urlChars);
/** The fixed headers a request carries ("X-Api-Version: 2"). */
const sentHeaders = z.array(draftText(400)).min(1).max(12).optional();
const changedTitles = z.array(draftText(120)).max(API_CONNECTOR_LIMITS.tools);
export const ConnectApiPreview = z.strictObject({
  service: draftText(80),
  host: draftHost,
  /** The path of its address, when it has one: on a shared host it says whose the address is. */
  basePath: sentPath.optional(),
  /** Where else a credential goes: the addresses (host and path) of an OAuth sign-in. The person confirms them too. */
  signInAt: z.array(draftText(2400)).min(1).max(2).optional(),
  auth: z.enum(["header_key", "query_key", "bearer", "basic", "company_sign_in"]),
  /** What a company sign-in asks for, by the service's own names, with the document's words for it. */
  permissions: z
    .array(
      z.strictObject({
        name: draftText(2400),
        note: draftText(200).optional(),
        /** The card did not ask for it before. */
        added: z.literal(true).optional(),
      }),
    )
    .max(API_CONNECTOR_LIMITS.scopes)
    .optional(),
  /** The header or the query parameter ("?token=") that carries the key, when the definition chooses it. */
  keyIn: draftText(66).optional(),
  actions: z
    .array(
      z.strictObject({
        title: draftText(120),
        changesData: z.boolean(),
        method: ApiMethod,
        path: sentPath,
        headers: sentHeaders,
        /** In an edit: what this version brings. The rest was there and stays as it is. */
        change: z.enum(["added", "changed"]).optional(),
        /** What a call may add to the address: a name, with its values when they are few ("status: open | closed"). */
        inputs: z.array(draftText(260)).min(1).max(API_CONNECTOR_LIMITS.properties).optional(),
      }),
    )
    .min(1)
    .max(API_CONNECTOR_LIMITS.tools),
  /** The read the key is tried with before it is saved: its title is a model's, so what is sent (a GET) goes with it. */
  keyCheck: z.strictObject({ title: draftText(120), path: sentPath, headers: sentHeaders }).optional(),
  /** How many operations the service's document has: the card never passes a part for the whole. */
  total: z.int().positive().optional(),
  outsideContent: z.boolean(),
  sourceHost: draftHost.optional(),
  warnings: draftWarnings,
  changes: z
    .strictObject({
      added: changedTitles,
      removed: changedTitles,
      changed: changedTitles,
      /** The addresses the saved keys went to until now, when this moves them. */
      addressesBefore: z.array(draftText(2400)).min(1).max(20).optional(),
      /** The header or parameter that carries the key changes. */
      keyMoves: z.literal(true).optional(),
    })
    .optional(),
  accounts: z
    .strictObject({
      own: z.int().nonnegative(),
      managed: z.array(
        z.strictObject({ accountId: Id, label: draftText(60), audienceLabel: draftText(512) }),
      ),
    })
    .optional(),
});
export type ConnectApiPreview = z.infer<typeof ConnectApiPreview>;
