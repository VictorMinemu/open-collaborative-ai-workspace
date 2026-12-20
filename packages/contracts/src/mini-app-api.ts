import { z } from "zod";
import { Id, IsoDateTime } from "./common";
import { miniAppLimits as limits, miniAppFits } from "./mini-app-limits";
import {
  MiniAppDigest,
  MiniAppField,
  MiniAppKey,
  MiniAppLabel,
  MiniAppMode,
  MiniAppOperation,
  MiniAppValue,
  MiniAppValues,
  miniAppUnique,
} from "./mini-app-schema";
import { MiniAppView } from "./mini-app-view";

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
export const MiniAppCall = z.discriminatedUnion("op", [
  ...MiniAppRead.options,
  ...MiniAppChange.options,
  z.strictObject({ op: z.literal("ocw.db.subscribe"), ...alias }),
  z.strictObject({ op: z.literal("ocw.db.unsubscribe"), ...alias }),
]);
export type MiniAppCall = z.infer<typeof MiniAppCall>;
export function isMiniAppChange(call: MiniAppCall): call is MiniAppChange {
  return call.op === "ocw.db.create" || call.op === "ocw.db.update" || call.op === "ocw.db.delete";
}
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
export const MiniAppErrorCode = z.enum([
  "conflict",
  "denied",
  "expired",
  "changed",
  "quota",
  "invalid",
  "unavailable",
  "cancelled",
]);
export type MiniAppErrorCode = z.infer<typeof MiniAppErrorCode>;
export const MiniAppResult = z
  .unknown()
  .refine((v) => miniAppFits(v, limits.resultBytes))
  .pipe(
    z.discriminatedUnion("kind", [
      MiniAppPage,
      MiniAppReceipt,
      z.strictObject({ kind: z.literal("subscription"), active: z.boolean() }),
      z.strictObject({ kind: z.literal("error"), code: MiniAppErrorCode }),
    ]),
  );
export type MiniAppResult = z.infer<typeof MiniAppResult>;

/** Projection for a mounted app. No board address, template, grant, author or private default crosses the frame. */
export const MiniAppProjection = z.strictObject({
  alias: MiniAppKey,
  label: MiniAppLabel,
  mode: MiniAppMode,
  fields: z.array(MiniAppField.refine((f) => f.default === undefined)).max(limits.fields),
  operations: z.array(MiniAppOperation).max(8).refine(miniAppUnique),
});
export type MiniAppProjection = z.infer<typeof MiniAppProjection>;
export const MiniAppSnapshot = z
  .strictObject({
    scope: MiniAppScope,
    view: MiniAppView,
    collections: z.array(MiniAppProjection).max(limits.collections),
    pages: z.record(MiniAppKey, MiniAppPage),
  })
  .refine(
    (v) =>
      miniAppFits(v, limits.initBytes) &&
      Object.keys(v.pages).every((key) => v.collections.some((c) => c.alias === key)),
  );
export type MiniAppSnapshot = z.infer<typeof MiniAppSnapshot>;
export const MiniAppMountRef = z.strictObject({ mountId: Id, scope: MiniAppScope, handle: MiniAppHandle });
export type MiniAppMountRef = z.infer<typeof MiniAppMountRef>;
export const MiniAppMountRequest = z.strictObject({ scope: MiniAppScope });
export const MiniAppMount = MiniAppMountRef.extend({
  expiresAt: IsoDateTime,
  lastSeq: z.int().nonnegative(),
  snapshot: MiniAppSnapshot,
}).refine((m) => sameAppScope(m.scope, m.snapshot.scope) && miniAppFits(m, limits.initBytes));
export type MiniAppMount = z.infer<typeof MiniAppMount>;
export function sameAppScope(a: MiniAppScope, b: MiniAppScope) {
  return (
    a.appId === b.appId &&
    a.releaseId === b.releaseId &&
    a.digest === b.digest &&
    a.generation === b.generation
  );
}
export const MiniAppConfirmation = z.strictObject({ id: Id, issuedAt: IsoDateTime });
export type MiniAppConfirmation = z.infer<typeof MiniAppConfirmation>;
export const MiniAppRpc = z
  .unknown()
  .refine((v) => miniAppFits(v, limits.requestBytes))
  .pipe(
    MiniAppMountRef.extend({
      seq: z.int().positive(),
      call: MiniAppCall,
      confirmation: MiniAppConfirmation.optional(),
    }).refine((r) => isMiniAppChange(r.call) === Boolean(r.confirmation)),
  );
export type MiniAppRpc = z.infer<typeof MiniAppRpc>;
/** Server reply only. Neither the mount handle nor this envelope goes to a frame. */
export const MiniAppRpcReply = z.strictObject({
  scope: MiniAppScope,
  mountId: Id,
  seq: z.int().positive(),
  alias: MiniAppKey,
  op: z.enum(MiniAppCall.options.map((c) => c.shape.op.value)),
  result: MiniAppResult,
});
export type MiniAppRpcReply = z.infer<typeof MiniAppRpcReply>;
export const MiniAppRenewed = z.strictObject({
  expiresAt: IsoDateTime,
  lastSeq: z.int().nonnegative(),
  lastCall: z.int().nonnegative(),
});
export type MiniAppRenewed = z.infer<typeof MiniAppRenewed>;
export const MiniAppSummary = z.strictObject({
  scope: MiniAppScope,
  title: MiniAppLabel,
  kind: z.enum(["page", "widget", "form"]),
  audience: z.enum(["person", "team", "organization", "management"]),
  number: z.int().positive(),
  active: z.boolean(),
  canShare: z.boolean(),
  canPublish: z.boolean(),
  audienceRevision: z.int().nonnegative(),
});
export type MiniAppSummary = z.infer<typeof MiniAppSummary>;
export const MiniAppIndex = z.strictObject({
  apps: z.array(MiniAppSummary).max(limits.appsPerOrg),
  canDraft: z.boolean(),
  canManage: z.boolean(),
});
export type MiniAppIndex = z.infer<typeof MiniAppIndex>;
