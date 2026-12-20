import { z } from "zod";
import { Id, IsoDateTime } from "./common";
import {
  FolderPath,
  FolderSha256,
  folderBytes,
  folderTextAllowed,
  folderTreeAllowed,
  FOLDER_LIMITS as L,
} from "./folder-policy";
import { FolderRevision, FolderWrite } from "./local-folders";
import { canonicalJson, TOOL_APPROVAL_LIMITS } from "./tool-approvals";

export const FolderGitId = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const FolderGitRef = z
  .string()
  .max(200)
  .regex(/^(?:HEAD|refs\/(?:heads|tags)\/[A-Za-z0-9][A-Za-z0-9._/-]*|[a-f0-9]{40}|[a-f0-9]{64})$/)
  .refine(
    (s) => !s.includes("..") && !s.includes("//") && !s.includes("/.") && !/[./]$|\.lock(?:\/|$)/.test(s),
  );
export const FolderSource = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("archive") }),
  z.strictObject({ kind: z.literal("git"), ref: FolderGitRef }),
]);
export type FolderSource = z.infer<typeof FolderSource>;
export const FolderMode = z
  .int()
  .min(0o400)
  .max(0o777)
  .refine((mode) => (mode & 0o022) === 0);
export const FolderFile = z.strictObject({
  path: FolderPath,
  bytes: z.int().nonnegative().max(L.file),
  mode: FolderMode,
  sha256: FolderSha256,
});
export type FolderFile = z.infer<typeof FolderFile>;
export const FolderManifest = z
  .strictObject({
    version: z.literal(1),
    complete: z.literal(true),
    commit: FolderGitId.optional(),
    files: z.array(FolderFile).max(L.nodes),
  })
  .refine(
    (m) =>
      m.files.every((f, i) => !i || m.files[i - 1]!.path < f.path) &&
      folderTreeAllowed(m.files.map((f) => f.path)) &&
      m.files.reduce((n, f) => n + f.bytes, folderBytes(JSON.stringify(m))) <= L.archive,
  );
export type FolderManifest = z.infer<typeof FolderManifest>;
export const FolderChange = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("added"), before: z.null(), after: FolderFile }),
  z.strictObject({ kind: z.literal("removed"), before: FolderFile, after: z.null() }),
  z
    .strictObject({ kind: z.enum(["edited", "mode", "renamed"]), before: FolderFile, after: FolderFile })
    .refine(({ kind, before: b, after: a }) => {
      if (kind === "renamed") return b.path !== a.path && a.sha256 === b.sha256 && a.bytes === b.bytes;
      if (a.path !== b.path) return false;
      return kind === "mode"
        ? a.sha256 === b.sha256 && a.bytes === b.bytes && a.mode !== b.mode
        : a.sha256 !== b.sha256;
    }),
]);
export type FolderChange = z.infer<typeof FolderChange>;
export const FolderChanges = z
  .array(FolderChange)
  .max(L.nodes * 2)
  .refine(
    (changes) =>
      folderTreeAllowed(changes.flatMap((c) => (c.before ? [c.before.path] : []))) &&
      folderTreeAllowed(changes.flatMap((c) => (c.after ? [c.after.path] : []))),
  );
export const FolderResult = z.strictObject({
  version: z.literal(1),
  baseline: FolderSha256,
  manifest: FolderManifest,
  changes: FolderChanges,
});
export type FolderResult = z.infer<typeof FolderResult>;
export const FolderPhase = z.enum(["preparing", "staged", "executing", "closing", "stopped", "released"]);
export type FolderPhase = z.infer<typeof FolderPhase>;
export const FolderDisposition = z.enum(["waiting", "pending", "empty", "applied", "discarded", "expired"]);
export type FolderDisposition = z.infer<typeof FolderDisposition>;
export const FolderSessionStatus = z.strictObject({
  startId: Id.optional(),
  returnFailed: z.boolean().optional(),
  frozenAt: IsoDateTime.nullable().optional(),
  dispatchedAt: IsoDateTime.nullable().optional(),
  originReleasedAt: IsoDateTime.nullable().optional(),
  folderId: Id,
  generation: z.int().positive(),
  preparationId: Id,
  originDeviceId: Id,
  serviceDeviceId: Id,
  sessionId: Id.nullable(),
  phase: FolderPhase,
  disposition: FolderDisposition,
  baseline: FolderSha256,
  createdAt: IsoDateTime,
  lastContactAt: IsoDateTime.nullable(),
  releasedAt: IsoDateTime.nullable(),
  expiresAt: IsoDateTime.nullable(),
  resultId: Id.nullable(),
});
export type FolderSessionStatus = z.infer<typeof FolderSessionStatus>;
export const FolderSessionStatusList = z.strictObject({ sessions: z.array(FolderSessionStatus) });
export const FolderDecision = z.enum(["apply", "keep", "copy"]);
export const FolderApplyOutcome = z.enum(["applied", "kept", "conflict", "pending", "failed"]);
export const FolderApplyReceipt = z.strictObject({
  resultId: Id,
  selectionId: Id,
  generation: z.int().positive(),
  items: z.array(z.strictObject({ itemId: Id, outcome: FolderApplyOutcome })).max(4000),
});
export const FolderReviewRequest = z.strictObject({ approvalId: Id, actionHash: FolderSha256 });
export const FolderWriteReview = FolderReviewRequest.extend({
  folderId: Id,
  revision: FolderRevision,
  path: FolderPath,
  before: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("absent") }),
    z.strictObject({
      kind: z.literal("existing"),
      sha256: FolderSha256,
      text: z.string().refine((t) => folderTextAllowed(t, L.read)),
    }),
  ]),
});
export type FolderWriteReview = z.infer<typeof FolderWriteReview>;
export function folderApprovalFits(value: unknown) {
  try {
    return folderBytes(canonicalJson(value)) <= Math.min(L.approval, TOOL_APPROVAL_LIMITS.argumentsBytes);
  } catch {
    return false;
  }
}
export const localFolderApproval = z
  .strictObject({
    organizationId: Id,
    requesterId: Id,
    agentId: Id,
    eventId: Id,
    deviceId: Id,
    revision: FolderRevision,
    call: FolderWrite,
    generation: z.int().nonnegative(),
    sha256: FolderSha256,
    bytes: z.int().nonnegative().max(L.write),
  })
  .refine((x) => folderBytes(x.call.text) === x.bytes && folderApprovalFits(x));
export type LocalFolderApproval = z.infer<typeof localFolderApproval>;
