import { z } from "zod";
import { Id, IsoDateTime } from "./common";
import { FolderSha256, FOLDER_LIMITS as L } from "./folder-policy";
import { FolderSource, FolderWriteReview } from "./folder-snapshot";
import { FolderCallResult, FolderRefusal, FolderRevision, localFolderCall } from "./local-folders";
import { RuntimeId } from "./session-events";

export const FolderCapabilities = z
  .strictObject({
    recovery: z.literal(1).optional(),
    source: z.strictObject({ version: z.literal(1), write: z.boolean() }).optional(),
    service: z
      .strictObject({
        version: z.literal(1),
        isolated: z.literal(true),
        supervised: z.literal(true),
        proxyOnly: z.literal(true),
        runtimes: z.array(RuntimeId).min(1).max(2),
      })
      .optional(),
  })
  .refine((c) => !!c.source || !!c.service || !!c.recovery);
export type FolderCapabilities = z.infer<typeof FolderCapabilities>;
const identity = {
  organizationId: Id,
  ownerId: Id,
  folderId: Id,
  generation: z.int().positive(),
  preparationId: Id,
  originDeviceId: Id,
  serviceDeviceId: Id,
};
export const FolderPreparation = z
  .strictObject({ ...identity, phase: z.literal("preparation") })
  .refine((g) => g.originDeviceId !== g.serviceDeviceId);
export type FolderPreparation = z.infer<typeof FolderPreparation>;
export const FolderExecution = z
  .strictObject({ ...identity, phase: z.literal("execution"), sessionId: Id })
  .refine((g) => g.originDeviceId !== g.serviceDeviceId);
export type FolderExecution = z.infer<typeof FolderExecution>;
export const folderGeneration = z.discriminatedUnion("phase", [FolderPreparation, FolderExecution]);
export type FolderGeneration = z.infer<typeof folderGeneration>;
export const FolderGeneration = folderGeneration;
export function sameFolderGeneration(a: FolderGeneration, b: FolderGeneration) {
  return (
    a.organizationId === b.organizationId &&
    a.ownerId === b.ownerId &&
    a.originDeviceId === b.originDeviceId &&
    a.serviceDeviceId === b.serviceDeviceId &&
    a.folderId === b.folderId &&
    a.preparationId === b.preparationId &&
    a.generation === b.generation &&
    a.phase === b.phase &&
    (a.phase === "preparation" || (b.phase === "execution" && a.sessionId === b.sessionId))
  );
}
const directed = { operationId: Id, generation: folderGeneration };
export const FolderCommand = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.enum(["consent", "read", "write", "review"]),
    operationId: Id,
    folderId: Id,
    revision: FolderRevision,
  }),
  z.strictObject({ action: z.enum(["freeze", "stage"]), operationId: Id, generation: FolderPreparation }),
  z.strictObject({ action: z.literal("execute"), operationId: Id, generation: FolderExecution }),
  z.strictObject({ ...directed, action: z.literal("stop"), stopId: Id }),
  z.strictObject({ ...directed, action: z.enum(["handoff", "release", "cleanup", "forget"]) }),
]);
export type FolderCommand = z.infer<typeof FolderCommand>;
export function supportsFolderCommand(
  c: FolderCapabilities | undefined,
  v: FolderCommand,
  deviceId: string,
  proxy: boolean,
) {
  if (!("generation" in v)) return !!c?.source && (v.action !== "write" || c.source.write);
  if (
    v.action === "freeze" ||
    v.action === "forget" ||
    (v.action === "release" && deviceId === v.generation.originDeviceId)
  )
    return deviceId === v.generation.originDeviceId && !!c?.source;
  return (
    deviceId === v.generation.serviceDeviceId &&
    ((!!c?.service && proxy) ||
      (!!(c?.service || c?.recovery) && ["stop", "release", "handoff", "cleanup"].includes(v.action)))
  );
}
export const FolderReceipt = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("stopped"),
    generation: folderGeneration,
    stopId: Id,
    quiescent: z.literal(true),
  }),
  z.strictObject({
    kind: z.literal("handoff"),
    generation: folderGeneration,
    stopId: Id,
    handoffId: Id,
    empty: z.boolean(),
  }),
  z.strictObject({ kind: z.literal("released"), generation: folderGeneration, releaseId: Id }),
  z.strictObject({ kind: z.literal("staged"), generation: FolderPreparation, stageId: Id }),
]);
export type FolderReceipt = z.infer<typeof FolderReceipt>;
export const FolderTransfer = z
  .strictObject({
    claimId: Id,
    objectId: Id,
    operationId: Id,
    generation: folderGeneration,
    direction: z.enum(["upload", "download"]),
    purpose: z.enum(["snapshot", "result"]),
    revision: FolderRevision,
    reviewRevision: FolderRevision.optional(),
    sha256: FolderSha256,
    manifestSha256: FolderSha256,
    bytes: z.int().positive().max(L.archive),
    expiresAt: IsoDateTime,
  })
  .refine(
    (t) =>
      t.reviewRevision === undefined ||
      (t.purpose === "result" && t.direction === "download" && t.reviewRevision > t.revision),
  );
export type FolderTransfer = z.infer<typeof FolderTransfer>;
export const FolderTransferRequest = z.strictObject({
  reviewRevision: FolderRevision.optional(),
  generation: folderGeneration,
  previous: Id.optional(),
});
export type FolderTransferRequest = z.infer<typeof FolderTransferRequest>;
export const FolderTransferStatus = z.strictObject({
  state: z.enum(["ready", "busy", "complete"]),
  transfer: FolderTransfer,
});
export type FolderTransferStatus = z.infer<typeof FolderTransferStatus>;
export const FolderCallClaim = z
  .strictObject({
    operationId: Id,
    nonce: Id,
    organizationId: Id,
    ownerId: Id,
    deviceId: Id,
    requesterId: Id,
    agentId: Id,
    eventId: Id,
    folderId: Id,
    revision: FolderRevision,
    call: localFolderCall,
    actionHash: FolderSha256,
    expiresAt: IsoDateTime,
    review: z.strictObject({ approvalId: Id, actionHash: FolderSha256 }).optional(),
  })
  .refine(
    (c) =>
      "folderId" in c.call &&
      c.call.folderId === c.folderId &&
      c.requesterId === c.ownerId &&
      (!c.review || c.call.op === "write"),
  );
export type FolderCallClaim = z.infer<typeof FolderCallClaim>;
export const FolderPermit = z.strictObject({ nonce: Id, actionHash: FolderSha256, revision: FolderRevision });
export type FolderPermit = z.infer<typeof FolderPermit>;
export const FolderLink = z.strictObject({ linkId: Id });
export const FolderCommit = FolderLink.extend({ permit: FolderPermit });
export const FolderOperationResult = z.union([FolderCallResult, FolderWriteReview]);
export type FolderOperationResult = z.infer<typeof FolderOperationResult>;
export const FolderOperationReply = FolderCommit.extend({ result: FolderOperationResult });
export type FolderOperationReply = z.infer<typeof FolderOperationReply>;
export const FolderCommitPermit = FolderPermit.extend({ validUntil: IsoDateTime });
export type FolderCommitPermit = z.infer<typeof FolderCommitPermit>;
export const FolderTransferFailure = z.strictObject({ operationId: Id, code: FolderRefusal });

/** Bound by native consent. Changes require a fresh preview with a new start id.
 * The API derives the human, devices, audience and payer from current membership. */
export const FolderLeaseIntent = z
  .strictObject({
    startId: Id,
    folderId: Id,
    revision: FolderRevision,
    originDeviceId: Id,
    serviceDeviceId: Id,
    serviceOwnerId: Id,
    runtime: RuntimeId,
    model: z
      .string()
      .min(1)
      .max(256)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
    source: FolderSource,
    audienceHash: FolderSha256,
    payerHash: FolderSha256.optional(),
    consentHash: FolderSha256.optional(),
    targetHash: FolderSha256.optional(),
    baseline: FolderSha256,
    sha256: FolderSha256,
    bytes: z.int().positive().max(L.archive),
    files: z.int().min(0).max(L.nodes),
  })
  .refine((s) => s.originDeviceId !== s.serviceDeviceId);
export type FolderLeaseIntent = z.infer<typeof FolderLeaseIntent>;

export const FolderStageGrant = z.strictObject({
  generation: FolderPreparation,
  stageId: Id,
  revision: FolderRevision,
  baseline: FolderSha256,
  sha256: FolderSha256,
  bytes: z.int().positive().max(L.archive),
  files: z.int().min(0).max(L.nodes),
  runtime: RuntimeId,
  model: FolderLeaseIntent.shape.model,
  deadline: IsoDateTime,
});
export type FolderStageGrant = z.infer<typeof FolderStageGrant>;
export const FolderStaged = z.strictObject({
  kind: z.literal("staged"),
  generation: FolderPreparation,
  stageId: Id,
  baseline: FolderSha256,
  sha256: FolderSha256,
});
export type FolderStaged = z.infer<typeof FolderStaged>;

export const FolderExecutionPermit = z.strictObject({
  generation: FolderExecution,
  runtime: RuntimeId,
  model: FolderLeaseIntent.shape.model,
  deadline: IsoDateTime,
});
export type FolderExecutionPermit = z.infer<typeof FolderExecutionPermit>;

/** The caller must be looking at this exact binding. The server reads the
 * bound session under the lease lock and chooses the actual Stop identity. */
export const FolderCloseRequest = z.strictObject({
  generation: z.int().positive(),
  sessionId: Id.nullable(),
  action: z.enum(["return", "discard"]),
});
export type FolderCloseRequest = z.infer<typeof FolderCloseRequest>;
export const FolderClosure = z.strictObject({
  generation: FolderGeneration,
  stopId: Id,
  stageId: Id,
  baseline: FolderSha256,
  revision: FolderRevision,
});
export type FolderClosure = z.infer<typeof FolderClosure>;
export const FolderStopEvidence = z
  .strictObject({
    kind: z.literal("stopped"),
    closure: FolderClosure,
    quiescent: z.literal(true),
    highWater: z.int().positive(),
    state: z.enum(["absent", "partial", "staged"]),
  })
  .refine(
    (v) =>
      v.highWater === v.closure.generation.generation &&
      (v.state !== "absent" || v.closure.generation.phase === "preparation"),
  );
export type FolderStopEvidence = z.infer<typeof FolderStopEvidence>;
/** The device JWT and the live, directed channel authenticate the service.
 * Ed25519 makes persisted evidence independently verifiable on replay. */
export const FolderStopProof = z.strictObject({
  evidence: FolderStopEvidence,
  publicKey: z.string().regex(/^[a-zA-Z0-9+/]{59}=$/),
  signature: z.string().regex(/^[a-zA-Z0-9+/]{86}==$/),
});
export type FolderStopProof = z.infer<typeof FolderStopProof>;
