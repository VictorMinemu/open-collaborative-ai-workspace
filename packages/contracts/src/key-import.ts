import { z } from "zod";
import { Id, IsoDateTime } from "./common";
import { privateAction } from "./private-action";
import { CanonicalSignInOrigin } from "./signin-profile";

export const KEY_IMPORT_LIMITS = Object.freeze({
  parserRevision: 1,
  inputBytes: 2 * 1024 * 1024,
  records: 500,
  depth: 24,
  fields: 64,
  stringBytes: 8192,
  decodedBytes: 2 * 1024 * 1024,
  selected: 100,
  previewBytes: 128 * 1024,
  confirmationBytes: 1024 * 1024,
  heapMb: 64,
  rssMb: 160,
  ms: 5000,
  concurrency: 2,
  receiptSeconds: 300,
});
export const KEY_IMPORT_RECEIPT = "x-ocw-import-receipt";
export const KEY_IMPORT_SELECTION = "x-ocw-import-selection";
export const KeyImportReason = z.enum(["unsupported", "origin", "factor", "incomplete"]);
export const KeyImportOrdinal = z.number().int().min(1).max(KEY_IMPORT_LIMITS.records);
export const KeyImportRow = z.union([
  z.strictObject({ ordinal: KeyImportOrdinal, reason: KeyImportReason }),
  z.strictObject({ ordinal: KeyImportOrdinal, id: Id, origin: CanonicalSignInOrigin }),
]);
export type KeyImportRow = z.infer<typeof KeyImportRow>;
export const KeyImportPreview = z.strictObject({
  receiptId: Id,
  expiresAt: IsoDateTime,
  profileExpiresAt: IsoDateTime,
  rows: z.array(KeyImportRow).max(KEY_IMPORT_LIMITS.records),
});
export type KeyImportPreview = z.infer<typeof KeyImportPreview>;
export const KeyImportSelection = z
  .array(Id)
  .min(1)
  .max(KEY_IMPORT_LIMITS.selected)
  .refine((ids) => new Set(ids).size === ids.length);
export const KeyImportResult = z.strictObject({
  created: z.number().int().min(1).max(KEY_IMPORT_LIMITS.selected),
  skipped: z.number().int().nonnegative().max(KEY_IMPORT_LIMITS.records),
});
export type KeyImportResult = z.infer<typeof KeyImportResult>;
export function keyImportAction(
  p: Pick<KeyImportPreview, "receiptId" | "expiresAt" | "profileExpiresAt">,
  ids: string[],
) {
  return privateAction("key.import", p.receiptId, KEY_IMPORT_LIMITS.parserRevision, {
    expiresAt: p.expiresAt,
    profileExpiresAt: p.profileExpiresAt,
    ids: KeyImportSelection.parse(ids).sort(),
  });
}
