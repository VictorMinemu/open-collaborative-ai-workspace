import { z } from "zod";
import { Id, IsoDateTime } from "./common";
import { MiniAppFields, MiniAppHandle, MiniAppMountRef, MiniAppQuery, MiniAppScope } from "./mini-app-api";
import { miniAppLimits as limits, miniAppFits } from "./mini-app-limits";
import { MiniAppDigest, MiniAppLabel, MiniAppValues, miniAppUnique } from "./mini-app-schema";

export const MiniAppTarget = z.strictObject({ kind: z.enum(["person", "team", "organization"]), id: Id });
export type MiniAppTarget = z.infer<typeof MiniAppTarget>;
export const MiniAppRights = z
  .strictObject({
    id: Id,
    read: z.boolean(),
    write: z.boolean(),
    export: z.boolean(),
    recipient: z.boolean(),
  })
  .refine((r) => r.read && (!r.recipient || (!r.export && !r.write)));
export type MiniAppRights = z.infer<typeof MiniAppRights>;
export const MiniAppGrant = z.strictObject({
  target: MiniAppTarget,
  open: z.literal(true),
  collections: z
    .array(MiniAppRights)
    .max(limits.collections)
    .refine((c) => miniAppUnique(c.map((r) => r.id))),
});
export type MiniAppGrant = z.infer<typeof MiniAppGrant>;
export const MiniAppAccessRequest = z.strictObject({
  scope: MiniAppScope,
  audienceRevision: z.int().nonnegative(),
  action: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("grant"), grant: MiniAppGrant }),
    z.strictObject({ kind: z.literal("revoke"), target: MiniAppTarget }),
  ]),
});
export type MiniAppAccessRequest = z.infer<typeof MiniAppAccessRequest>;
export const MiniAppAccessCommit = MiniAppAccessRequest.extend({ preview: MiniAppDigest });
export type MiniAppAccessCommit = z.infer<typeof MiniAppAccessCommit>;
export const MiniAppAccessView = z.strictObject({
  preview: MiniAppDigest,
  effective: z
    .array(
      z
        .strictObject({
          id: Id,
          readers: z.int().nonnegative(),
          writers: z.int().nonnegative(),
          exporters: z.int().nonnegative(),
        })
        .refine((c) => c.writers <= c.readers && c.exporters <= c.readers),
    )
    .max(limits.collections),
  audienceRevision: z.int().nonnegative(),
  grants: z.array(MiniAppGrant),
  affected: z.int().nonnegative(),
  retained: z.int().nonnegative(),
  collections: z
    .array(
      z.strictObject({
        id: Id,
        label: MiniAppLabel,
        recipient: z.boolean(),
        writable: z.boolean(),
        exportable: z.boolean(),
      }),
    )
    .max(limits.collections),
});
export type MiniAppAccessView = z.infer<typeof MiniAppAccessView>;
export const MiniAppExportRequest = MiniAppMountRef.extend({
  collectionId: Id,
  query: MiniAppQuery.omit({ cursor: true, limit: true, count: true }).extend({ fields: MiniAppFields }),
});
export type MiniAppExportRequest = z.infer<typeof MiniAppExportRequest>;
const proposal = {
  collectionId: Id,
  days: z.int().min(1).max(limits.publicDays).default(1),
  fields: MiniAppFields,
};
export const MiniAppPublicProposal = z.discriminatedUnion("mode", [
  z.strictObject({
    ...proposal,
    mode: z.literal("read"),
    rows: z.array(Id).min(1).max(limits.pageRows).refine(miniAppUnique),
  }),
  z.strictObject({ ...proposal, mode: z.literal("submit") }),
]);
export type MiniAppPublicProposal = z.infer<typeof MiniAppPublicProposal>;
export const MiniAppPublicAction = z
  .unknown()
  .refine((v) => miniAppFits(v, limits.requestBytes))
  .pipe(
    z.discriminatedUnion("op", [
      z.strictObject({ op: z.literal("open"), handle: MiniAppHandle }),
      z.strictObject({ op: z.literal("check"), handle: MiniAppHandle }),
      z.strictObject({
        op: z.literal("submit"),
        handle: MiniAppHandle,
        attempt: MiniAppHandle,
        values: MiniAppValues,
      }),
    ]),
  );
export type MiniAppPublicAction = z.infer<typeof MiniAppPublicAction>;
export const MiniAppPublicLink = z.strictObject({
  id: Id,
  revision: z.int().positive(),
  canRotate: z.boolean(),
  mode: z.enum(["read", "submit"]),
  expiresAt: IsoDateTime,
  active: z.boolean(),
});
export const MiniAppLinkReveal = z.strictObject({ url: z.url(), link: MiniAppPublicLink });
export type MiniAppPublicLink = z.infer<typeof MiniAppPublicLink>;
export type MiniAppLinkReveal = z.infer<typeof MiniAppLinkReveal>;
export const MiniAppSubmissionReceipt = z.strictObject({ submitted: z.literal(true) });
