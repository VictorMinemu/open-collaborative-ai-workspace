// The chosen path is confined to FolderAuthorityRequest on the inherited local pipe.
// The preload and the browser only exchange the public intent and outcome schemas.
import { z } from "zod";
import { Id, IsoDateTime } from "./common";
import {
  FolderAlias,
  FolderPath,
  FolderSha256,
  folderTextAllowed,
  FOLDER_LIMITS as L,
} from "./folder-policy";
import { FolderResultRef } from "./folder-result";
import {
  FolderApplyReceipt,
  FolderChange,
  FolderChanges,
  FolderFile,
  FolderGitId,
  FolderSource,
} from "./folder-snapshot";
import { FolderGeneration, FolderLeaseIntent, FolderPreparation } from "./folder-transfer";
import { FolderGrant, FolderGrants, FolderRefusal, FolderRevision } from "./local-folders";
import { canonicalJson } from "./tool-approvals";

export const FolderDisplayName = z
  .string()
  .min(1)
  .max(128)
  .refine((s) => folderTextAllowed(s) && !/\p{C}/u.test(s));
export const FolderDesktopIdentity = z.strictObject({
  organizationId: Id,
  ownerId: Id,
  deviceId: Id,
  ownerName: FolderDisplayName,
  deviceName: FolderDisplayName,
  agents: z.array(z.strictObject({ agentId: Id, name: FolderDisplayName })).max(512),
});
export type FolderDesktopIdentity = z.infer<typeof FolderDesktopIdentity>;
const FolderLocalAccess = z.strictObject({
  folderId: Id,
  revision: FolderRevision,
  grants: FolderGrants,
  ready: z.boolean(),
  pendingSync: z.boolean(),
});
const LocalAccess = { connected: z.boolean(), local: z.array(FolderLocalAccess).max(128) };
export const FolderDevice = FolderDesktopIdentity.pick({
  ownerId: true,
  organizationId: true,
  deviceId: true,
}).extend(LocalAccess);
export type FolderDevice = z.infer<typeof FolderDevice>;
export const FolderChoose = z.strictObject({
  kind: z.literal("choose"),
  alias: FolderAlias,
  grant: FolderGrant.optional(),
});
export const FolderManage = z
  .strictObject({
    kind: z.literal("manage"),
    folderId: Id,
    revision: FolderRevision,
    agentId: Id,
    grant: FolderGrant.nullable(),
  })
  .refine((v) => !v.grant || v.agentId === v.grant.agentId);
export type FolderChoose = z.infer<typeof FolderChoose>;
export type FolderManage = z.infer<typeof FolderManage>;
export const FolderIntent = z.discriminatedUnion("kind", [FolderChoose, FolderManage]);
export type FolderIntent = z.infer<typeof FolderIntent>;
export const FolderFailure = z.strictObject({ kind: z.literal("refused"), code: FolderRefusal });
export const FolderSaved = z.strictObject({
  kind: z.literal("saved"),
  folderId: Id,
  revision: FolderRevision,
  pendingSync: z.boolean(),
});
export const FolderOutcome = z.discriminatedUnion("kind", [FolderFailure, FolderSaved]);
export type FolderOutcome = z.infer<typeof FolderOutcome>;
const ticket = { ticket: Id, digest: FolderSha256 };
export const FolderConsentPreview = z.strictObject({
  kind: z.literal("confirm"),
  ...ticket,
  expiresAt: z.int().positive(),
  alias: FolderAlias,
  grants: FolderGrants,
});
export type FolderConsentPreview = z.infer<typeof FolderConsentPreview>;
// The web can review a path-free summary. Only the private channel can
// acquire the single-use ticket needed after the native dialog.
export const FolderExportSelection = z
  .strictObject({
    startId: Id,
    folderId: Id,
    revision: FolderRevision,
    originDeviceId: Id,
    serviceDeviceId: Id,
    runtime: FolderLeaseIntent.shape.runtime,
    model: FolderLeaseIntent.shape.model,
    source: FolderSource,
  })
  .refine((s) => s.originDeviceId !== s.serviceDeviceId);
export type FolderExportSelection = z.infer<typeof FolderExportSelection>;
const targetNames = {
  serviceName: FolderDisplayName,
  serviceOwnerName: FolderDisplayName,
  serviceOwnerId: Id,
  administrators: z.int().nonnegative(),
};
export const FolderDestination = z.strictObject({
  ...targetNames,
  serviceDeviceId: Id,
  runtime: FolderLeaseIntent.shape.runtime,
  models: z.array(FolderLeaseIntent.shape.model).min(1).max(512),
});
export const FolderDestinations = z.strictObject({ destinations: z.array(FolderDestination).max(512) });
export type FolderDestinations = z.infer<typeof FolderDestinations>;
export const FolderPreflight = z.strictObject({
  ...targetNames,
  selection: FolderExportSelection,
  audienceHash: FolderSha256,
  payerHash: FolderSha256,
  targetHash: FolderSha256,
});
export type FolderPreflight = z.infer<typeof FolderPreflight>;
export const FolderExclusions = z.strictObject({
  protected: z.int().nonnegative(),
  binary: z.int().nonnegative(),
  unsafe: z.int().nonnegative(),
});
export const FolderExportPreview = z
  .strictObject({
    kind: z.literal("preview"),
    selection: FolderExportSelection,
    ...targetNames,
    alias: FolderAlias,
    digest: FolderSha256,
    expiresAt: z.int().positive(),
    commit: FolderGitId.optional(),
    baseline: FolderSha256,
    files: z.int().min(0).max(L.nodes),
    bytes: z.int().positive().max(L.archive),
    exclusions: FolderExclusions,
  })
  .refine((p) => (p.selection.source.kind === "git") === (p.commit !== undefined));
export type FolderExportPreview = z.infer<typeof FolderExportPreview>;
export const FolderExportProof = z.strictObject({ startId: Id, digest: FolderSha256 });
export type FolderExportProof = z.infer<typeof FolderExportProof>;
export const FolderExportStart = FolderLeaseIntent.safeExtend({
  payerHash: FolderSha256,
  consentHash: FolderSha256,
  targetHash: FolderSha256,
});
export type FolderExportStart = z.infer<typeof FolderExportStart>;
export const FolderExportStarted = z.strictObject({
  kind: z.literal("started"),
  startId: Id,
  preparationId: Id,
  generation: z.int().positive(),
});
export const FolderExportOutcome = z.discriminatedUnion("kind", [FolderFailure, FolderExportStarted]);
export type FolderExportOutcome = z.infer<typeof FolderExportOutcome>;
export const FolderPreviewOutcome = z.discriminatedUnion("kind", [FolderFailure, FolderExportPreview]);
export type FolderPreviewOutcome = z.infer<typeof FolderPreviewOutcome>;
export const FolderFreezeProof = z.strictObject({
  generation: FolderPreparation,
  baseline: FolderSha256,
  sha256: FolderSha256,
  consentHash: FolderSha256,
});
export const FolderGenerationRequest = z.strictObject({ generation: FolderGeneration });
// Only the paired main window can ask for a comparison. A renderer never
// supplies file names to read, a baseline or a diff as authority.
export const FolderComparisonTarget = FolderResultRef.extend({ resultId: Id });
export type FolderComparisonTarget = z.infer<typeof FolderComparisonTarget>;
export const FolderComparisonProof = z.strictObject({
  target: FolderComparisonTarget,
  previewId: Id,
  digest: FolderSha256,
});
export type FolderComparisonProof = z.infer<typeof FolderComparisonProof>;
export const FolderComparisonRequest = FolderComparisonProof.extend({ itemId: Id });
export type FolderComparisonRequest = z.infer<typeof FolderComparisonRequest>;
export const FolderComparisonItem = z
  .strictObject({
    itemId: Id,
    change: FolderChange,
    saved: FolderFile.nullable(),
    destination: FolderFile.nullable(),
    status: z.enum(["ready", "conflict", "withheld", "applied", "kept"]),
    reason: z.enum([
      "unchanged",
      "modified",
      "replaced",
      "missing",
      "occupied",
      "unavailable",
      "uncertain",
      "complete",
    ]),
  })
  .refine(
    (i) =>
      (!i.saved || i.saved.path === (i.change.before ?? i.change.after).path) &&
      (!i.destination || (i.change.kind === "renamed" && i.destination.path === i.change.after.path)) &&
      (i.status === "ready"
        ? i.reason === "unchanged" &&
          !i.destination &&
          canonicalJson(i.saved) === canonicalJson(i.change.before)
        : i.status === "withheld"
          ? (i.reason === "unavailable" || i.reason === "uncertain") && !i.saved && !i.destination
          : i.status === "conflict"
            ? ["modified", "replaced", "missing", "occupied"].includes(i.reason)
            : i.reason === "complete"),
  );
export type FolderComparisonItem = z.infer<typeof FolderComparisonItem>;
export const FolderComparison = FolderComparisonProof.extend({
  kind: z.literal("comparison"),
  alias: FolderAlias,
  folderId: Id,
  baseline: FolderSha256,
  createdAt: IsoDateTime,
  expiresAt: IsoDateTime,
  validUntil: z.int().positive(),
  items: z
    .array(FolderComparisonItem)
    .min(1)
    .max(2 * L.nodes),
}).refine(
  (c) =>
    c.validUntil <= Date.parse(c.expiresAt) &&
    new Set(c.items.map((i) => i.itemId)).size === c.items.length &&
    FolderChanges.safeParse(c.items.map((i) => i.change)).success,
);
export type FolderComparison = z.infer<typeof FolderComparison>;
const ComparisonText = z
  .string()
  .max(L.file)
  .refine((t) => folderTextAllowed(t, L.file))
  .nullable();
export const FolderComparisonFile = FolderComparisonRequest.extend({
  kind: z.literal("comparison-file"),
  validUntil: z.int().positive(),
  base: ComparisonText,
  saved: ComparisonText,
  returned: ComparisonText,
  destination: ComparisonText,
});
export type FolderComparisonFile = z.infer<typeof FolderComparisonFile>;
export const FolderComparisonOutcome = z.union([FolderFailure, FolderComparison]);
export type FolderComparisonOutcome = z.infer<typeof FolderComparisonOutcome>;
export const FolderComparisonFileOutcome = z.union([FolderFailure, FolderComparisonFile]);
export type FolderComparisonFileOutcome = z.infer<typeof FolderComparisonFileOutcome>;

export const FolderSelectionChoice = z.discriminatedUnion("decision", [
  z.strictObject({ itemId: Id, decision: z.literal("apply"), remove: z.boolean() }),
  z.strictObject({ itemId: Id, decision: z.literal("keep") }),
  z.strictObject({ itemId: Id, decision: z.literal("copy"), path: FolderPath }),
]);
export type FolderSelectionChoice = z.infer<typeof FolderSelectionChoice>;
export const FolderSelection = FolderComparisonProof.extend({
  choices: z
    .array(FolderSelectionChoice)
    .min(1)
    .max(2 * L.nodes),
}).refine((s) => new Set(s.choices.map((i) => i.itemId)).size === s.choices.length);
export type FolderSelection = z.infer<typeof FolderSelection>;
export const FolderApplyConfirmation = z
  .strictObject({
    kind: z.literal("confirm-apply"),
    ...ticket,
    selection: FolderSelection,
    validUntil: z.int().positive(),
    alias: FolderAlias,
    baseline: FolderSha256,
    selectionId: Id,
    items: z
      .array(FolderComparisonItem)
      .min(1)
      .max(2 * L.nodes),
  })
  .refine(
    (c) =>
      c.items.length === c.selection.choices.length &&
      c.items.every((item, i) => {
        const choice = c.selection.choices[i];
        return (
          item.itemId === choice?.itemId &&
          (item.status === "ready" || item.status === "conflict") &&
          (choice.decision === "keep" ||
            (choice.decision === "copy"
              ? !!item.change.after
              : item.status === "ready" &&
                choice.remove === (item.change.kind === "removed" || item.change.kind === "renamed")))
        );
      }),
  );
export type FolderApplyConfirmation = z.infer<typeof FolderApplyConfirmation>;
export const FolderAppliedSelection = z.strictObject({
  kind: z.literal("applied-selection"),
  receipt: FolderApplyReceipt,
  pendingSync: z.boolean(),
});
export type FolderAppliedSelection = z.infer<typeof FolderAppliedSelection>;
export const FolderApplication = z.union([FolderFailure, FolderAppliedSelection]);
export type FolderApplication = z.infer<typeof FolderApplication>;
export const FolderInterrupted = z.strictObject({ kind: z.literal("interrupted"), accepted: z.boolean() });
export const FolderInterruptOutcome = z.union([FolderFailure, FolderInterrupted]);
export type FolderInterruptOutcome = z.infer<typeof FolderInterruptOutcome>;
const original = { folderId: Id, originDeviceId: Id, revision: FolderRevision };
export const FolderRecoveryQuery = z.strictObject({ ...original, cursor: Id.optional() });
export type FolderRecoveryQuery = z.infer<typeof FolderRecoveryQuery>;
export const FolderRecoveryItem = z.strictObject({
  id: Id,
  path: FolderPath,
  createdAt: IsoDateTime,
  bytes: z.int().nonnegative().max(L.file),
  sha256: FolderSha256,
  lateSave: z.boolean(),
});
export type FolderRecoveryItem = z.infer<typeof FolderRecoveryItem>;
export const FolderRecoveryList = z.strictObject({
  kind: z.literal("recovery"),
  query: FolderRecoveryQuery,
  items: z.array(FolderRecoveryItem).max(L.list),
  next: Id.nullable(),
});
export type FolderRecoveryList = z.infer<typeof FolderRecoveryList>;
export const FolderRecoveryOutcome = z.union([FolderFailure, FolderRecoveryList]);
export type FolderRecoveryOutcome = z.infer<typeof FolderRecoveryOutcome>;
export const FolderRecoveryRequest = z.strictObject({
  ...original,
  id: Id,
  sha256: FolderSha256,
  path: FolderPath,
});
export type FolderRecoveryRequest = z.infer<typeof FolderRecoveryRequest>;
export const FolderCopyConfirmation = z
  .strictObject({
    kind: z.literal("confirm-copy"),
    ...ticket,
    validUntil: z.int().positive(),
    request: FolderRecoveryRequest,
    source: FolderRecoveryItem,
    alias: FolderAlias,
  })
  .refine(
    (v) =>
      v.source.id === v.request.id &&
      v.source.sha256 === v.request.sha256 &&
      v.source.path !== v.request.path,
  );
export type FolderCopyConfirmation = z.infer<typeof FolderCopyConfirmation>;
export const FolderCopied = z.strictObject({ kind: z.literal("copied"), id: Id, path: FolderPath });
export type FolderCopied = z.infer<typeof FolderCopied>;
export const FolderCopyOutcome = z.union([FolderFailure, FolderCopied]);
export type FolderCopyOutcome = z.infer<typeof FolderCopyOutcome>;

export const FolderAuthorityRequest = z.discriminatedUnion("step", [
  z.strictObject({
    step: z.literal("apply-review"),
    identity: FolderDesktopIdentity,
    selection: FolderSelection,
  }),
  z.strictObject({ step: z.literal("apply-confirm"), identity: FolderDesktopIdentity, ...ticket }),
  z.strictObject({ step: z.literal("apply-cancel"), identity: FolderDesktopIdentity, ...ticket }),
  z.strictObject({
    step: z.literal("apply-interrupt"),
    identity: FolderDesktopIdentity,
    proof: FolderComparisonProof,
  }),
  z.strictObject({
    step: z.literal("recovery-list"),
    identity: FolderDesktopIdentity,
    query: FolderRecoveryQuery,
  }),
  z.strictObject({
    step: z.literal("recovery-review"),
    identity: FolderDesktopIdentity,
    request: FolderRecoveryRequest,
  }),
  z.strictObject({ step: z.literal("recovery-confirm"), identity: FolderDesktopIdentity, ...ticket }),
  z.strictObject({ step: z.literal("recovery-cancel"), identity: FolderDesktopIdentity, ...ticket }),
  z.strictObject({
    step: z.literal("compare"),
    identity: FolderDesktopIdentity,
    target: FolderComparisonTarget,
  }),
  z.strictObject({
    step: z.literal("compare-file"),
    identity: FolderDesktopIdentity,
    request: FolderComparisonRequest,
  }),
  z.strictObject({ step: z.literal("access"), identity: FolderDesktopIdentity }),
  z.strictObject({
    step: z.literal("export-preview"),
    identity: FolderDesktopIdentity,
    selection: FolderExportSelection,
  }),
  z.strictObject({
    step: z.literal("export-review"),
    identity: FolderDesktopIdentity,
    proof: FolderExportProof,
  }),
  z.strictObject({ step: z.literal("export-confirm"), identity: FolderDesktopIdentity, ...ticket }),
  z.strictObject({ step: z.literal("export-cancel"), identity: FolderDesktopIdentity, ...ticket }),
  z
    .strictObject({
      step: z.literal("prepare"),
      identity: FolderDesktopIdentity,
      intent: FolderIntent,
      narrowOnly: z.literal(true).optional(),
      root: z.string().min(1).max(4096).optional(),
    })
    .refine((v) => (v.intent.kind === "choose") === (v.root !== undefined)),
  z.strictObject({
    step: z.literal("confirm"),
    identity: FolderDesktopIdentity,
    narrowOnly: z.literal(true).optional(),
    ...ticket,
  }),
  z.strictObject({ step: z.literal("cancel"), identity: FolderDesktopIdentity, ...ticket }),
]);
export type FolderAuthorityRequest = z.infer<typeof FolderAuthorityRequest>;
export const FolderAuthorityReply = z.union([
  FolderComparison,
  FolderComparisonFile,
  FolderApplyConfirmation,
  FolderAppliedSelection,
  FolderInterrupted,
  FolderRecoveryList,
  FolderCopyConfirmation,
  FolderCopied,
  FolderConsentPreview,
  FolderExportPreview,
  FolderExportStarted,
  z.strictObject({ kind: z.literal("confirm-export"), preview: FolderExportPreview, ticket: Id }),
  FolderOutcome,
  z.strictObject({ kind: z.literal("access"), ...LocalAccess }),
]);
export type FolderAuthorityReply = z.infer<typeof FolderAuthorityReply>;
