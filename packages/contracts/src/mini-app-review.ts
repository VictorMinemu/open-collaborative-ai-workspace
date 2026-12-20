import { z } from "zod";
import { Id, IsoDateTime } from "./common";
import { MiniAppScope, MiniAppSummary } from "./mini-app-api";
import { miniAppLimits as limits, miniAppBytes } from "./mini-app-limits";
import { MiniAppPublicProjection, MiniAppPublicState } from "./mini-app-public";
import { MiniAppDigest, MiniAppKey, MiniAppLabel, MiniAppManifest, MiniAppValue } from "./mini-app-schema";
import { MiniAppAccessView, MiniAppGrant, MiniAppPublicProposal } from "./mini-app-sharing";
import { MiniAppView } from "./mini-app-view";

const draft = { requestId: Id, manifest: MiniAppManifest, base: MiniAppScope.optional() };
export const MiniAppDraftRequest = z.union([
  z.strictObject({
    ...draft,
    source: z
      .string()
      .min(1)
      .max(limits.sourceBytes)
      .refine((value) => value.isWellFormed() && miniAppBytes(value) <= limits.sourceBytes),
  }),
  z.strictObject({ ...draft, attachmentId: Id }),
]);
export type MiniAppDraftRequest = z.infer<typeof MiniAppDraftRequest>;
export const MiniAppDraftSummary = z.strictObject({
  appId: Id,
  versionId: Id,
  digest: MiniAppDigest,
  title: MiniAppLabel,
  authorId: Id,
  submittedAt: IsoDateTime,
  base: MiniAppScope.nullable(),
  state: z.enum(["private", "pending", "rejected", "published"]),
});
export type MiniAppDraftSummary = z.infer<typeof MiniAppDraftSummary>;
export const MiniAppDraft = MiniAppDraftSummary.extend({
  manifest: MiniAppManifest,
  view: MiniAppView,
  provenance: z.literal("outside_content"),
  sourceHash: MiniAppDigest,
  schemaHash: MiniAppDigest,
  bindingHash: MiniAppDigest,
  canDiscard: z.boolean(),
  canRequest: z.boolean(),
  previous: MiniAppManifest.nullable().optional(),
});
export type MiniAppDraft = z.infer<typeof MiniAppDraft>;
export const MiniAppRelease = z.strictObject({
  scope: MiniAppScope,
  versionId: Id,
  number: z.int().positive(),
  publishedAt: IsoDateTime,
  active: z.boolean(),
  recoverable: z.boolean(),
});
export type MiniAppRelease = z.infer<typeof MiniAppRelease>;
export const MiniAppTransform = z.discriminatedUnion("kind", [
  z
    .strictObject({ kind: z.literal("rename"), collectionId: Id, from: MiniAppKey, to: MiniAppKey })
    .refine((t) => t.from !== t.to),
  z.strictObject({
    kind: z.literal("convert"),
    collectionId: Id,
    field: MiniAppKey,
    to: z.enum(["text", "date", "number", "boolean", "choice"]),
  }),
  z.strictObject({ kind: z.literal("default"), collectionId: Id, field: MiniAppKey, value: MiniAppValue }),
  z.strictObject({
    kind: z.literal("map"),
    collectionId: Id,
    field: MiniAppKey,
    values: z
      .array(z.strictObject({ from: MiniAppValue, to: MiniAppValue }))
      .min(1)
      .max(limits.choices),
  }),
  z.strictObject({ kind: z.literal("retain"), collectionId: Id, field: MiniAppKey }),
]);
export type MiniAppTransform = z.infer<typeof MiniAppTransform>;
const transforms = z.array(MiniAppTransform).max(limits.collections * limits.fields);
export const MiniAppImpactRequest = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("release"), versionId: Id, transforms }),
  z.strictObject({ kind: z.literal("recovery"), releaseId: Id, transforms }),
  z.strictObject({ kind: z.literal("public"), scope: MiniAppScope, proposal: MiniAppPublicProposal }),
]);
export type MiniAppImpactRequest = z.infer<typeof MiniAppImpactRequest>;
export const MiniAppReviewRequest = z.strictObject({ previewId: Id });
export const MiniAppReviewKind = z.enum(["publish", "migration", "recovery", "public"]);
export type MiniAppReviewKind = z.infer<typeof MiniAppReviewKind>;
export const MiniAppImpact = z.strictObject({
  kind: MiniAppReviewKind,
  affected: z.int().nonnegative(),
  rejected: z.int().nonnegative(),
  retained: z.int().nonnegative(),
  changes: z
    .array(
      z.strictObject({
        kind: z.enum(["added", "removed", "changed"]),
        collectionId: Id,
        field: MiniAppKey.optional(),
      }),
    )
    .max(2 * limits.collections * (limits.fields + 1)),
  reversible: z.boolean(),
});
export type MiniAppImpact = z.infer<typeof MiniAppImpact>;
export const MiniAppReview = z.strictObject({
  previewId: Id,
  appId: Id,
  versionId: Id,
  requestedBy: Id,
  approvalId: Id.nullable(),
  expiresAt: IsoDateTime,
  status: z.enum(["preview", "pending", "approved", "rejected", "withdrawn", "stale", "expired"]),
  base: MiniAppScope.nullable(),
  digest: MiniAppDigest,
  sourceHash: MiniAppDigest,
  bindingHash: MiniAppDigest,
  schemaHash: MiniAppDigest,
  before: MiniAppManifest.nullable(),
  after: MiniAppManifest,
  impact: MiniAppImpact,
  request: MiniAppImpactRequest,
  projection: MiniAppPublicProjection.optional(),
  dataRevision: z.int().nonnegative(),
  audienceRevision: z.int().nonnegative(),
  canDecide: z.boolean(),
});
export type MiniAppReview = z.infer<typeof MiniAppReview>;

export const MiniAppDraftHistory = z.strictObject({
  drafts: z.array(MiniAppDraftSummary).max(limits.draftsPerMember),
});
export const MiniAppDone = z.strictObject({ ok: z.literal(true) });

export const MiniAppHistory = z.strictObject({ releases: z.array(MiniAppRelease).max(limits.versions) });
export type MiniAppHistory = z.infer<typeof MiniAppHistory>;
export const MiniAppUnpublish = z.strictObject({ scope: MiniAppScope });
export const MiniAppDetails = z.strictObject({
  summary: MiniAppSummary,
  versionId: Id,
  publishedAt: IsoDateTime,
  active: z.boolean(),
  canOpen: z.boolean(),
  publicAccess: MiniAppPublicState.optional(),
  grants: z.array(MiniAppGrant).max(1000).optional(),
  exportable: z
    .array(z.strictObject({ id: Id, alias: MiniAppKey }))
    .max(limits.collections)
    .optional(),
  collections: MiniAppAccessView.shape.collections,
});
export type MiniAppDetails = z.infer<typeof MiniAppDetails>;
