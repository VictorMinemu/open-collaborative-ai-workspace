import { z } from "zod";
import { AppReviewChange } from "./app-review";
import {
  APP_LIMITS,
  AppCollections,
  AppDescription,
  AppDraft,
  AppFilter,
  AppIcon,
  AppKey,
  AppName,
  AppNote,
  AppServiceInput,
  AppServiceTool,
  AppShareRole,
  AppSource,
  AppValuesInput,
} from "./apps";
import type { TurnToolFlags } from "./bot-capabilities";
import { Id } from "./common";

/**
 * ADR-0173: what a personal agent (`ocw_apps`, `ocw_app_data`) and a Work Zone session do with mini apps for the person
 * they work for. The API checks every call and answers in text for the model, problems included, so a caller passes both
 * along and needs no copy of these shapes.
 */
export const APP_TOOL_LIMITS = Object.freeze({
  /** Making an app takes several tries, so these calls have their own budget in a turn. */
  callsPerTurn: 40,
  rowsPerCall: 50,
  edits: 40,
  /** Characters of one answer: a piece of the source, or as many rows as fit. */
  answerChars: 60_000,
});

const app = { appId: Id };

export const AppsCall = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("list"), deleted: z.boolean().default(false) }),
  z.strictObject({ action: z.literal("guide") }),
  /** Connected services an app could use. `service`: the tools of one. `tools`: what these take. */
  z.strictObject({
    action: z.literal("services"),
    service: z.string().trim().min(1).max(200).optional(),
    tools: z.array(AppServiceTool).min(1).max(APP_LIMITS.serviceTools).optional(),
  }),
  z.strictObject({ action: z.literal("read"), ...app, from: z.number().int().min(0).default(0) }),
  AppDraft.extend({ action: z.literal("create") }),
  z.strictObject({
    action: z.literal("change"),
    ...app,
    /** The version the change was written on. Needed with a whole new page. */
    baseVersionId: Id.optional(),
    name: AppName.optional(),
    icon: AppIcon.optional(),
    description: AppDescription.optional(),
    collections: AppCollections.optional(),
    /** All of them. An empty list takes them away. */
    services: z.array(AppServiceInput).max(APP_LIMITS.services).optional(),
    html: AppSource.optional(),
    /** Exact pieces of the current page and what replaces them, in order. */
    edits: z
      .array(z.strictObject({ find: z.string().min(1), replace: z.string() }))
      .min(1)
      .max(APP_TOOL_LIMITS.edits)
      .optional(),
    note: AppNote.default(""),
  }),
  z.strictObject({ action: z.literal("versions"), ...app }),
  /** What the page reported while people used it. */
  z.strictObject({ action: z.literal("problems"), ...app }),
  z.strictObject({ action: z.literal("restore"), ...app, versionId: Id }),
  /** `with`: a person's or a team's name or id, or `company`. */
  z.strictObject({
    action: z.literal("share"),
    ...app,
    with: z.string().trim().min(1).max(120),
    role: AppShareRole.default("use"),
  }),
  z.strictObject({ action: z.literal("unshare"), ...app, with: z.string().trim().min(1).max(120) }),
  /** `project`: a project's name or id. Nothing runs until the person confirms. */
  z.strictObject({
    action: z.literal("review"),
    ...app,
    collection: AppKey,
    project: z.string().trim().min(1).max(200),
    at: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "a time such as 02:00")
      .default("02:00"),
    timeZone: z.string().trim().min(1).max(64),
    instructions: z.string().trim().max(4000).optional(),
    name: z.string().trim().min(1).max(60).optional(),
    ...AppReviewChange.shape,
  }),
  z.strictObject({ action: z.literal("delete"), ...app }),
  z.strictObject({ action: z.literal("undelete"), ...app }),
]);
export type AppsCall = z.infer<typeof AppsCall>;

const scalar = z.union([z.string().max(1000), z.number(), z.boolean()]);
/** As an app's own code writes it: `{ status: "Open" }`, or a list of filters. */
const where = z
  .union([
    z.array(AppFilter).max(APP_LIMITS.filters),
    z.record(z.string().max(40), z.union([scalar, z.null(), z.array(z.string().max(200)).max(64)])),
  ])
  .default([]);
const search = z.string().trim().max(200).optional();
const version = z.number().int().positive();
const several = <T extends z.ZodType>(row: T) => z.array(row).min(1).max(APP_TOOL_LIMITS.rowsPerCall);

export const AppDataCall = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("query"),
    ...app,
    collection: AppKey,
    where,
    search,
    /** Field names, `-` first for the last ones first. */
    sort: z.array(z.string().max(41)).max(APP_LIMITS.sorts).default([]),
    limit: z.number().int().min(1).max(100).default(50),
    offset: z.number().int().min(0).max(APP_LIMITS.offset).default(0),
  }),
  z.strictObject({
    action: z.literal("summary"),
    ...app,
    collection: AppKey,
    where,
    search,
    by: z.string().max(40).optional(),
    sum: z.string().max(40).optional(),
  }),
  z.strictObject({ action: z.literal("add"), ...app, collection: AppKey, rows: several(AppValuesInput) }),
  z.strictObject({
    action: z.literal("update"),
    ...app,
    rows: several(z.strictObject({ id: Id, version, values: AppValuesInput })),
  }),
  z.strictObject({ action: z.literal("remove"), ...app, rows: several(z.strictObject({ id: Id, version })) }),
]);
export type AppDataCall = z.infer<typeof AppDataCall>;

export const APP_TOOL_NAMES = ["ocw_apps", "ocw_app_data"] as const;
export const AppToolName = z.enum(APP_TOOL_NAMES);
export type AppToolName = z.infer<typeof AppToolName>;
/** The route decides what outside content still allows, and taints the turn when an answer carries other people's words. */
export const APP_TOOL_FLAGS: TurnToolFlags = { untrustedOutput: false, sideEffecting: true };

/** `POST /agent-channel/v1/apps`. `call` is checked by the tool, so a mistake comes back as sentences. */
export const AgentChannelApps = z.strictObject({
  eventId: Id,
  agentId: Id,
  tool: AppToolName,
  call: z.record(z.string(), z.unknown()),
});
export type AgentChannelApps = z.infer<typeof AgentChannelApps>;
export const AppToolReply = z.object({
  ok: z.boolean(),
  code: z.string().max(64).nullable().default(null),
  text: z.string(),
  /** The answer carries what somebody else wrote. */
  outside: z.boolean().default(false),
});
export type AppToolReply = z.infer<typeof AppToolReply>;
