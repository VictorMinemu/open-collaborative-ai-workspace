import { createHash } from "node:crypto";
import { Id, PERSONAL_EXPORT_LIMITS as limits, ReviewDigest } from "@ocw/contracts";
import { z } from "zod";
import type { ObjectStorage } from "../artifact";

const coordinates = z.strictObject({
  organizationId: Id,
  exportId: Id,
  generationId: Id,
  attemptId: Id,
  partId: Id,
  partNo: z
    .int()
    .min(1)
    .max(limits.bytes / limits.partBytes),
});
export const ExportPart = coordinates.extend({
  bytes: z.int().min(1).max(limits.partBytes),
  digest: ReviewDigest,
});
export type ExportPart = z.infer<typeof ExportPart>;
export type PartAddress = z.infer<typeof coordinates>;
export const partDigest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export function partKey(part: PartAddress) {
  const value = "digest" in part ? ExportPart.parse(part) : coordinates.parse(part);
  const { organizationId, exportId, generationId, attemptId, partId, partNo } = value;
  return `personal-exports/v1/${organizationId}/${exportId}/${generationId}/${attemptId}/${String(partNo).padStart(3, "0")}-${partId}`;
}
function requireIntegrity(valid: boolean): asserts valid {
  if (!valid) throw new Error("Private archive part unavailable");
}
export async function storePart(
  storage: ObjectStorage,
  part: ExportPart,
  body: Uint8Array,
  signal: AbortSignal,
) {
  const key = partKey(part);
  signal.throwIfAborted();
  requireIntegrity(body.length === part.bytes && partDigest(body) === part.digest);
  await storage.put(key, body, "application/octet-stream", signal);
  signal.throwIfAborted();
}

/** Read through the private client, never through presigned object URLs. The
 * verifier path streams without allocating a second part alongside the writer. */
async function verified(storage: ObjectStorage, part: ExportPart, signal: AbortSignal, buffer?: Buffer) {
  const key = partKey(part);
  signal.throwIfAborted();
  requireIntegrity((await storage.head(key))?.size === part.bytes);
  signal.throwIfAborted();
  const stream = await storage.stream(key, signal);
  const hash = createHash("sha256");
  const stop = () => {
    stream.destroy();
  };
  signal.addEventListener("abort", stop, { once: true });
  let total = 0;
  try {
    signal.throwIfAborted();
    for await (const bytes of stream) {
      signal.throwIfAborted();
      requireIntegrity(bytes instanceof Uint8Array && total + bytes.length <= part.bytes);
      hash.update(bytes);
      buffer?.set(bytes, total);
      total += bytes.length;
    }
    requireIntegrity(total === part.bytes && hash.digest("hex") === part.digest);
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener("abort", stop);
    stream.destroy();
  }
}
export function verifyPart(storage: ObjectStorage, part: ExportPart, signal: AbortSignal) {
  return verified(storage, part, signal);
}
export async function readPart(storage: ObjectStorage, part: ExportPart, signal: AbortSignal) {
  const { bytes } = ExportPart.parse(part);
  const buffer = Buffer.allocUnsafe(bytes);
  await verified(storage, part, signal, buffer);
  return buffer;
}
export async function removePart(storage: ObjectStorage, part: PartAddress) {
  const key = partKey(part);
  await storage.remove([key]);
  requireIntegrity((await storage.head(key)) === null);
}
