import { z } from "zod";
import { Id } from "./common";
import { SessionArtifactFailure, SessionArtifactPublishPayload, SessionFileSelection } from "./device-link";
import { detectSensitive, hasBlockingFinding } from "./sensitive-data";
import { WorkLaunchSource } from "./work-launch";
import { WORK_PROJECT_LIMITS } from "./work-projects";
import { WorkSessionFileLookupRequest } from "./work-session";
import { SessionFileReadPayload, SessionFileWritePayload } from "./work-session-files";
import { ArtifactPolicyRevision, ArtifactRetentionDays } from "./work-zone-policy";

// PostgreSQL compares UUIDs independent of case. Deduplicate on that same identity.
const stableId = Id.toLowerCase();
export const SessionArtifactPublishRequest = z.strictObject({
  operationId: stableId,
  policyRevision: ArtifactPolicyRevision,
  selection: WorkSessionFileLookupRequest.options[1].omit({ kind: true }),
  recipientIds: z
    .array(stableId)
    .min(1)
    .max(WORK_PROJECT_LIMITS.userIdsMax)
    .refine((ids) => new Set(ids).size === ids.length),
});
export type SessionArtifactPublishRequest = z.infer<typeof SessionArtifactPublishRequest>;

/** The device builds the claim, upload and complete routes at its configured runtime origin.
 * Only the authenticated HTTP exchange supplies transient upload instructions. */
export const RUNTIME_ARTIFACT_ROUTE = "/api/v1/runtime/artifacts";

/** Live decision for a single selected document. It carries no storage authority. */
export const SessionArtifactSourcePolicy = SessionArtifactPublishPayload.extend({
  mode: z.enum(["enabled", "encrypted_only", "disabled"]),
  maxBytes: SessionFileReadPayload.shape.maxBytes,
});
export type SessionArtifactSourcePolicy = z.infer<typeof SessionArtifactSourcePolicy>;

// Complete inspection in memory. A smaller organization limit always wins.
export const SESSION_ARTIFACT_DOCUMENT_MAX_BYTES = 1024 * 1024;

const documentType = z.enum(["text/plain", "text/markdown"]);
const INSPECTION_MS = 2000;

export const SessionArtifactManifest = z.strictObject({
  sizeBytes: SessionFileWritePayload.shape.sizeBytes.max(SESSION_ARTIFACT_DOCUMENT_MAX_BYTES),
  sha256: SessionFileWritePayload.shape.sha256.unwrap(),
  contentType: documentType,
  policyRevision: SessionArtifactPublishPayload.shape.policyRevision,
  checks: z.literal("passed"),
});
export type SessionArtifactManifest = z.infer<typeof SessionArtifactManifest>;

export const SessionArtifactTransferStatus = z.discriminatedUnion("status", [
  z.strictObject({ transferId: Id, status: z.literal("pending"), expiresAt: z.iso.datetime().max(32) }),
  z.strictObject({ transferId: Id, status: z.literal("failed"), error: SessionArtifactFailure }),
  z.strictObject({ transferId: Id, status: z.literal("published"), artifactId: Id }),
]);
export type SessionArtifactTransferStatus = z.infer<typeof SessionArtifactTransferStatus>;

/** Use the same strict declaration at the host and again when verifying the frozen object. */
export function sessionArtifactContentType(path: string): z.infer<typeof documentType> | undefined {
  if (!SessionFileSelection.shape.path.safeParse(path).success) return undefined;
  if (/\.txt$/i.test(path)) return "text/plain";
  if (/\.(md|markdown)$/i.test(path)) return "text/markdown";
  return undefined;
}

type Inspection =
  | { ok: true; contentType: z.infer<typeof documentType> }
  | { ok: false; error: "unsafe_content" | "too_large" | "check_failed" };

function activeDocument(text: string): boolean {
  // Only ordinary text. Restrict control characters, raw markup, active links and
  // recognizable script or container headers even under an allowed extension.
  const start = text.trimStart();
  return (
    /\p{Cc}/u.test(text.replace(/[\t\r\n]/g, "")) ||
    /^(?:MZ|%PDF-|%!PS|#!|@?echo\s+off\b|@?rem\s|(?:powershell|pwsh|cmd)(?:\.exe)?\s)/i.test(start) ||
    /^(?:(?:window|document|console|location)\s*\.|(?:alert|eval|require|import)\s*\(|(?:function|import|export|const|let|var)\s+)/i.test(
      start,
    ) ||
    /<[!?/a-z]|\b(?:javascript|vbscript|data|file)\s*:/i.test(text)
  );
}

/** Whole-document check. Neither findings nor decoder/checker diagnostics leave this function. */
export function inspectSessionArtifact(path: string, contentType: string, bytes: Uint8Array): Inspection {
  const failed = { ok: false, error: "check_failed" } as const;
  const unsafe = { ok: false, error: "unsafe_content" } as const;
  try {
    const started = performance.now();
    if (!(bytes instanceof Uint8Array)) return unsafe;
    if (bytes.byteLength > SESSION_ARTIFACT_DOCUMENT_MAX_BYTES) return { ok: false, error: "too_large" };
    const expected = sessionArtifactContentType(path);
    if (!expected || contentType !== expected) return unsafe;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let text: string;
    try {
      text = decoder.decode(bytes);
    } catch {
      return unsafe;
    }
    if (activeDocument(text)) return unsafe;
    const blocked = hasBlockingFinding(detectSensitive(text).findings);
    const elapsed = performance.now() - started;
    if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed >= INSPECTION_MS) return failed;
    return blocked ? unsafe : { ok: true, contentType: expected };
  } catch {
    return failed;
  }
}

/** ADR-0095. This key-free authority comes from the authenticated workspace, never from a
 * signed URL or a command. It remains separate from the pre-inspection source decision. */
const uploadIds = {
  transferId: Id,
  sessionId: Id,
  stagingId: Id,
  attemptId: Id,
};
export const SessionArtifactUploadAuthority = z.strictObject({
  ...uploadIds,
  organizationId: Id,
  policyRevision: SessionArtifactManifest.shape.policyRevision,
  storageOrigin: z
    .string()
    .max(2048)
    .refine((value) => {
      const parsed = URL.parse(value);
      return parsed?.protocol === "https:" && parsed.origin === value;
    }),
  bucket: z
    .string()
    .min(3)
    .max(63)
    .regex(/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/)
    .refine((name) => !name.includes("..")),
  expiresAt: z.iso.datetime().max(32),
});
export type SessionArtifactUploadAuthority = z.infer<typeof SessionArtifactUploadAuthority>;

export const SessionArtifactUploadRequest = z.strictObject({
  attemptId: Id,
  manifest: SessionArtifactManifest,
});
export type SessionArtifactUploadRequest = z.infer<typeof SessionArtifactUploadRequest>;

/** Single transient runtime response. Never embed in persisted commands, events, jobs or audit. */
export const SessionArtifactUploadInstruction = z
  .strictObject({
    ...uploadIds,
    version: z.literal(1),
    method: z.literal("PUT"),
    manifest: SessionArtifactManifest,
    url: z.string().min(1).max(8192),
    expiresAt: z.iso.datetime().max(32),
    headers: z.strictObject({
      "content-type": z.literal("application/octet-stream"),
      "content-length": z.string().regex(/^[1-9][0-9]{0,7}$/),
    }),
    key: z
      .string()
      .length(44)
      .regex(/^[A-Za-z0-9+/]{43}=$/),
  })
  .refine((body) => body.headers["content-length"] === String(body.manifest.sizeBytes + 29));
export type SessionArtifactUploadInstruction = z.infer<typeof SessionArtifactUploadInstruction>;

// Echo the server-issued command, never a path or caller-selected actor.
export const SessionArtifactClaimRequest = SessionArtifactPublishPayload;
export type SessionArtifactClaimRequest = z.infer<typeof SessionArtifactClaimRequest>;

const attempt = z.strictObject({
  operationId: Id,
  selection: SessionFileSelection,
  policy: SessionArtifactSourcePolicy,
  authority: SessionArtifactUploadAuthority,
});
export const SessionArtifactClaim = z
  .discriminatedUnion("state", [
    attempt.extend({ state: z.literal("claimed") }),
    attempt.extend({ state: z.literal("uploading"), manifest: SessionArtifactManifest }),
    attempt.extend({ state: z.literal("verifying"), manifest: SessionArtifactManifest }),
    attempt.extend({ state: z.literal("verified"), manifest: SessionArtifactManifest, receiptId: Id }),
  ])
  .refine((result) => {
    const { authority: a, policy: p, selection: s } = result;
    return (
      p.mode !== "disabled" &&
      p.transferId === a.transferId &&
      p.sessionId === a.sessionId &&
      p.policyRevision === a.policyRevision &&
      p.selectionIdentity === s.identity &&
      s.expiresAt === p.expiresAt &&
      Date.parse(a.expiresAt) <= Date.parse(p.expiresAt) &&
      (!("manifest" in result) ||
        (result.manifest.policyRevision === p.policyRevision &&
          result.manifest.sizeBytes <= p.maxBytes &&
          result.manifest.contentType === sessionArtifactContentType(s.path)))
    );
  });
export type SessionArtifactClaim = z.infer<typeof SessionArtifactClaim>;

// Complete repeats the immutable host observation. Only the verifier mints a receipt.
export const SessionArtifactCompleteRequest = SessionArtifactUploadRequest;
export type SessionArtifactCompleteRequest = z.infer<typeof SessionArtifactCompleteRequest>;
export const SessionArtifactCompletion = z.strictObject({
  transferId: Id,
  attemptId: Id,
  receiptId: Id,
});
export type SessionArtifactCompletion = z.infer<typeof SessionArtifactCompletion>;

const artifactVersion = z.number().int().positive().max(2147483647);
const shareRevision = z.strictObject({
  version: artifactVersion,
  shareId: stableId,
  expectedGeneration: artifactVersion,
});
export const SessionArtifactRevokeRequest = shareRevision;
export type SessionArtifactRevokeRequest = z.infer<typeof SessionArtifactRevokeRequest>;

// A first grant cannot silently replace an older (even revoked) share.
export const SessionArtifactGrantRequest = z.union([
  shareRevision.extend({ recipientId: stableId }),
  z.strictObject({
    version: artifactVersion,
    recipientId: stableId,
    shareId: z.null(),
    expectedGeneration: z.literal(0),
  }),
]);
export type SessionArtifactGrantRequest = z.infer<typeof SessionArtifactGrantRequest>;
export const SessionArtifactShare = z.strictObject({
  shareId: stableId,
  recipientId: stableId,
  generation: artifactVersion,
  state: z.enum(["active", "revoked"]),
});
export type SessionArtifactShare = z.infer<typeof SessionArtifactShare>;
export const SessionArtifactItem = z.strictObject({
  artifactId: stableId,
  version: artifactVersion,
  filename: z
    .string()
    .min(1)
    .max(1024)
    .regex(/^[^/\\\r\n]+$/),
  contentType: documentType,
  sizeBytes: z.number().int().min(0).max(SESSION_ARTIFACT_DOCUMENT_MAX_BYTES),
  publishedAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  canDownload: z.boolean(),
  canShare: z.boolean(),
  // Only the publisher sees whether this revision's one result already exists.
  resultPosted: z.boolean().optional(),
  shares: z.array(SessionArtifactShare).optional(),
  // Only the publisher with current access to the original AI chat sees this choice.
  aiOrigin: z
    .strictObject({ conversationId: stableId, messageId: stableId, generation: stableId })
    .optional(),
});
export type SessionArtifactItem = z.infer<typeof SessionArtifactItem>;
// A viewer may manage an existing share without having a live checkout. Only a
// current generation can offer a new upload. The server rechecks every command.
export const SessionArtifactSharing = z.union([
  z.strictObject({ mode: z.enum(["disabled", "unavailable"]) }),
  z.strictObject({
    mode: z.enum(["enabled", "encrypted_only"]),
    retentionDays: ArtifactRetentionDays,
    policyRevision: ArtifactPolicyRevision,
    checkoutGeneration: WorkSessionFileLookupRequest.options[1].shape.checkoutGeneration.nullable(),
    recipientIds: z
      .array(stableId)
      .max(WORK_PROJECT_LIMITS.viewersMax)
      .refine((ids) => new Set(ids).size === ids.length),
  }),
]);
export type SessionArtifactSharing = z.infer<typeof SessionArtifactSharing>;
export const SessionArtifactList = z.strictObject({
  items: z.array(SessionArtifactItem),
  sharing: SessionArtifactSharing.optional(),
});
export type SessionArtifactList = z.infer<typeof SessionArtifactList>;

// The caller can identify one result notice. Its conversation, file and
// audience are always resolved by the server for this viewer.
export const SessionArtifactLinkRequest = z.strictObject({
  version: artifactVersion,
  action: z.enum(["preview", "download"]),
  origin: z.strictObject({ messageId: stableId, generation: stableId }).optional(),
});
export type SessionArtifactLinkRequest = z.infer<typeof SessionArtifactLinkRequest>;
export const SessionArtifactRedeemQuery = z.strictObject({
  token: z
    .string()
    .length(64)
    .regex(/^[A-Za-z0-9_-]{64}$/),
});
export type SessionArtifactRedeemQuery = z.infer<typeof SessionArtifactRedeemQuery>;
export const SessionArtifactLink = z.strictObject({
  url: z.string().regex(/^\/api\/v1\/work-artifacts\/redeem\?token=[A-Za-z0-9_-]{64}$/),
  expiresAt: z.iso.datetime(),
});
export type SessionArtifactLink = z.infer<typeof SessionArtifactLink>;

// Returning a result to AI Chat has no caller-selected chat or launch.
export const PostArtifactResultRequest = z.strictObject({
  operationId: stableId,
  expectedArtifactVersion: artifactVersion,
  destination: z.discriminatedUnion("kind", [
    WorkLaunchSource.options[0],
    WorkLaunchSource.options[1],
    z.strictObject({ kind: z.literal("ai_origin") }),
  ]),
});
export type PostArtifactResultRequest = z.infer<typeof PostArtifactResultRequest>;
export const PostArtifactResultResponse = z.strictObject({ messageId: stableId, generation: stableId });
export type PostArtifactResultResponse = z.infer<typeof PostArtifactResultResponse>;
