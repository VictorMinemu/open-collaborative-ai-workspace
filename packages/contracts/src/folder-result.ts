import { z } from "zod";
import { Id, IsoDateTime } from "./common";
import { FolderSha256, FOLDER_LIMITS as L } from "./folder-policy";
import {
  FolderApplyReceipt,
  type FolderChange,
  type FolderFile,
  FolderManifest,
  FolderResult,
} from "./folder-snapshot";
import { FolderClosure, FolderGeneration, FolderStopProof } from "./folder-transfer";
import { canonicalJson } from "./tool-approvals";

function occurrences(files: readonly FolderFile[]) {
  const found = new Map<string, FolderFile | null>();
  for (const f of files) found.set(f.sha256, found.has(f.sha256) ? null : f);
  return found;
}
const ordered = (a: string, b: string) => (a === b ? 0 : a < b ? -1 : 1);
const pathOf = (c: FolderChange) => (c.before ?? c.after).path;

/** Callers have complete, independently verified manifests. Content with
 * multiple possible sources or destinations stays an explicit add/remove. */
export function compareFolderFiles(base: FolderManifest, final: FolderManifest): FolderChange[] {
  const prior = new Map(base.files.map((f) => [f.path, f]));
  const next = new Map(final.files.map((f) => [f.path, f]));
  const from = occurrences(base.files),
    to = occurrences(final.files);
  const paired = new Set<string>(),
    changes: FolderChange[] = [];
  for (const before of base.files) {
    const after = next.get(before.path);
    if (after) {
      if (after.sha256 !== before.sha256) changes.push({ kind: "edited", before, after });
      else if (after.bytes !== before.bytes) throw Error("Inconsistent file digest");
      else if (after.mode !== before.mode) changes.push({ kind: "mode", before, after });
      continue;
    }
    const match = to.get(before.sha256);
    if (match && match.bytes === before.bytes && from.get(before.sha256) && !prior.has(match.path)) {
      changes.push({ kind: "renamed", before, after: match });
      paired.add(match.path);
    } else changes.push({ kind: "removed", before, after: null });
  }
  for (const after of final.files)
    if (!prior.has(after.path) && !paired.has(after.path))
      changes.push({ kind: "added", before: null, after });
  return changes.sort((a, b) => ordered(pathOf(a), pathOf(b)));
}

export const FolderResultIndex = z
  .strictObject({ base: FolderManifest, result: FolderResult })
  .refine(({ base, result }) => {
    if (result.manifest.commit) return false;
    try {
      return canonicalJson(result.changes) === canonicalJson(compareFolderFiles(base, result.manifest));
    } catch {
      return false;
    }
  });
export type FolderResultIndex = z.infer<typeof FolderResultIndex>;
export const folderResultEntries = (index: FolderResultIndex) =>
  index.result.changes.flatMap((c) => (c.after ? [c.after] : [])).sort((a, b) => ordered(a.path, b.path));
export const FolderResultContent = z.strictObject({
  sha256: FolderSha256,
  manifestSha256: FolderSha256,
  bytes: z.int().positive().max(L.archive),
});
export type FolderResultContent = z.infer<typeof FolderResultContent>;
export const FolderHandoffGrant = z.strictObject({ closure: FolderClosure, handoffId: Id });
export const FolderHandoff = z
  .strictObject({
    handoffId: Id,
    stop: FolderStopProof,
    content: FolderResultContent.nullable(),
  })
  .refine((v) => v.stop.evidence.state === (v.content ? "staged" : "absent"));
export type FolderHandoff = z.infer<typeof FolderHandoff>;
export const FolderHandoffStatus = z.strictObject({ state: z.enum(["upload", "ready", "retained"]) });
export type FolderHandoffStatus = z.infer<typeof FolderHandoffStatus>;
export const FolderHandoffReceipt = z.strictObject({
  handoffId: Id,
  retained: z.literal(true),
  empty: z.boolean(),
});
export type FolderHandoffReceipt = z.infer<typeof FolderHandoffReceipt>;

/** The authority remains stable even if a pending return is later applied,
 * discarded or expired. It names the exact, already committed closure. */
export const FolderCleanupGrant = z.strictObject({
  generation: FolderGeneration,
  cleanupId: Id,
  releaseId: Id,
  stopId: Id,
  stopDigest: FolderSha256,
  authorization: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("discard") }),
    z.strictObject({ kind: z.literal("handoff"), handoffId: Id, digest: FolderSha256 }),
  ]),
});
export type FolderCleanupGrant = z.infer<typeof FolderCleanupGrant>;

export const FolderReleaseGrant = z
  .strictObject({
    generation: FolderGeneration,
    releaseId: Id,
    baseline: FolderSha256,
    revision: z.int().positive(),
    requiresFreeze: z.boolean(),
  })
  .refine((g) => g.requiresFreeze || g.generation.phase === "preparation");
export type FolderReleaseGrant = z.infer<typeof FolderReleaseGrant>;

/** Pending summaries contain only stable references, counts and deadlines.
 * The authenticated original daemon obtains the sealed object descriptors. */
export const FolderResultRef = z.strictObject({
  preparationId: Id,
  generation: z.int().positive(),
  originDeviceId: Id,
});
export type FolderResultRef = z.infer<typeof FolderResultRef>;
export const FolderPendingResults = z.strictObject({
  results: z.array(
    FolderResultRef.extend({
      folderId: Id,
      resultId: Id,
      remaining: z
        .int()
        .min(1)
        .max(2 * L.nodes),
      disposition: z.literal("pending"),
      expiresAt: IsoDateTime,
    }),
  ),
});
export type FolderPendingResults = z.infer<typeof FolderPendingResults>;
export const FolderResultDiscard = FolderResultRef.extend({ confirm: z.literal(true) });
export type FolderResultDiscard = z.infer<typeof FolderResultDiscard>;
export const FolderResultGrant = z
  .strictObject({
    resultId: Id,
    generation: FolderGeneration,
    releaseId: Id,
    // Snapshot evidence never changes. A later bot-only update requires a
    // newly synchronized source review, without changing the frozen revision.
    revision: z.int().positive(),
    reviewRevision: z.int().positive().optional(),
    baseline: FolderSha256,
    content: FolderResultContent,
    createdAt: IsoDateTime,
    expiresAt: IsoDateTime,
    items: z
      .array(z.strictObject({ itemId: Id, outcome: z.enum(["pending", "applied", "kept"]) }))
      .min(1)
      .max(2 * L.nodes),
  })
  .refine((v) => v.reviewRevision === undefined || v.reviewRevision > v.revision)
  .refine((v) => new Set(v.items.map((x) => x.itemId)).size === v.items.length);
export type FolderResultGrant = z.infer<typeof FolderResultGrant>;
export const FolderForgetGrant = z.strictObject({
  generation: FolderGeneration,
  forgetId: Id,
  releaseId: Id,
  startId: Id,
  baseline: FolderSha256,
  sourceSha256: FolderSha256,
  resultSha256: FolderSha256.nullable(),
  disposition: z.enum(["empty", "discarded", "applied", "expired"]),
});
export type FolderForgetGrant = z.infer<typeof FolderForgetGrant>;

// A selection and its final receipt use immutable item IDs in the handoff's
// canonical order. Names, copy destinations, content and recovery stay local.
export const FolderApplyIntent = FolderResultRef.extend({
  reviewRevision: z.int().positive().optional(),
  resultId: Id,
  selectionId: Id,
  digest: FolderSha256,
  itemIds: z
    .array(Id)
    .min(1)
    .max(2 * L.nodes)
    .refine((v) => new Set(v).size === v.length),
});
export type FolderApplyIntent = z.infer<typeof FolderApplyIntent>;
export const FolderApplyPermit = FolderApplyIntent.extend({ expiresAt: IsoDateTime });
export type FolderApplyPermit = z.infer<typeof FolderApplyPermit>;
export const FolderApplyReport = FolderResultRef.extend({
  reviewRevision: z.int().positive().optional(),
  digest: FolderSha256,
  receipt: FolderApplyReceipt,
}).refine(
  (v) =>
    v.generation === v.receipt.generation &&
    v.receipt.items.length > 0 &&
    new Set(v.receipt.items.map((i) => i.itemId)).size === v.receipt.items.length,
);
export type FolderApplyReport = z.infer<typeof FolderApplyReport>;
