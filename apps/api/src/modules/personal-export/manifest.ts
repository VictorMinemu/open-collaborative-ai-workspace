import {
  PERSONAL_EXPORT_LIMITS as limits,
  PersonalExportCategories,
  PortableEntry,
  PortableManifest,
} from "@ocw/contracts";
import type { OwnedSource } from "../../lib/export-origin";
import { prepareStoredZip, type ZipStreamEntry } from "../../lib/zip-stream";
import { changed, type ExportContext, tooLarge } from "./context";
import { documentStream } from "./documents";
import { inspectableExtension, inspectExportEntry, privateTextIssue } from "./inspection";
import { type ExportRow, loadInventory } from "./inventory";
import { readAsOwner } from "./lease";
import type { ExportLease } from "./part-ledger";
import { lockExport } from "./request";
import { boundSize, categoryOf, exactSource, type FrozenSource } from "./sources";

type Descriptor = { entry: PortableEntry; proof: FrozenSource; index: number };
function describe(source: OwnedSource, proof: FrozenSource, localId: string): Descriptor[] {
  const category = categoryOf[proof.sourceKind];
  if (privateTextIssue(source.label)) throw changed();
  return source.entries.map(({ name, bytes, digest, type }, index) => {
    const extension = inspectableExtension(name, type);
    if (!extension || privateTextIssue(name)) throw changed();
    const path = category === "skills" ? `skills/${localId}/${name}` : `${category}/${localId}.${extension}`;
    const entry = PortableEntry.safeParse({
      category,
      localId,
      revision: source.revision,
      path,
      bytes,
      sha256: digest,
    });
    if (!entry.success) throw changed();
    return { entry: entry.data, proof, index };
  });
}

/** Neither the closures nor the central directory keep the document body.
 * Every open first re-derives the owner and rereads the exact version. I/O
 * starts after the transaction closes, and only inspected bytes can flow. */
function zipSource(
  ctx: ExportContext,
  lease: ExportLease,
  { entry, proof, index }: Descriptor,
): ZipStreamEntry {
  return {
    path: entry.path,
    size: entry.bytes,
    async *open(signal) {
      signal.throwIfAborted();
      const item = await readAsOwner(
        ctx,
        lease,
        async (tx) => (await exactSource(ctx, tx, proof)).entries[index],
      );
      if (!item || item.digest !== entry.sha256 || item.bytes !== entry.bytes) throw changed();
      let bytes: Uint8Array | undefined;
      const result = await inspectExportEntry(
        { ...item, open: (s) => documentStream(ctx.storage, item, s) },
        signal,
        (value) => {
          bytes = value;
        },
      );
      if (!result.eligible || !bytes || result.digest !== entry.sha256) throw changed();
      signal.throwIfAborted();
      yield bytes;
    },
  };
}
function manifest(job: ExportRow, descriptors: Descriptor[]) {
  const entries = descriptors
    .map((d) => d.entry)
    .sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  const declared = PortableManifest.safeParse({
    version: 1,
    encoding: "UTF-8",
    cutoff: new Date(job.cutoff).toISOString(),
    categories: PersonalExportCategories.parse(job.categories),
    entries,
    excluded: job.excluded,
    totals: { entries: entries.length, bytes: entries.reduce((sum, e) => sum + e.bytes, 0) },
  });
  if (!declared.success) throw tooLarge();
  return declared.data;
}

export async function prepareManifest(ctx: ExportContext, lease: ExportLease, signal: AbortSignal) {
  const { job, proofs } = await readAsOwner(ctx, lease, async (tx) => {
    const job = await lockExport(tx, lease.exportId);
    if (!job || job.generationId !== lease.generationId || job.status !== "preparing") throw changed();
    return { job, proofs: await loadInventory(tx, job) };
  });
  const descriptors: Descriptor[] = [];
  let total = 0;
  for (let offset = 0; offset < proofs.length; offset += 25) {
    signal.throwIfAborted();
    const batch = proofs.slice(offset, offset + 25);
    await readAsOwner(ctx, lease, async (tx) => {
      for (const [index, proof] of batch.entries()) {
        signal.throwIfAborted();
        const item = await exactSource(ctx, tx, proof);
        const localId = String(offset + index + 1).padStart(6, "0");
        for (const descriptor of describe(item, proof, localId)) {
          total += descriptor.entry.bytes;
          boundSize(descriptors.length + 1, total);
          descriptors.push(descriptor);
        }
      }
    });
  }
  const index = manifest(job, descriptors);
  const prepared = await prepareStoredZip(
    descriptors.map((row) => zipSource(ctx, lease, row)),
    signal,
    (rows) => {
      if (
        rows.length !== index.entries.length ||
        rows.some((row, i) => {
          const expected = index.entries[i];
          return (
            !expected ||
            expected.path !== row.path ||
            expected.bytes !== row.size ||
            expected.sha256 !== row.sha256
          );
        })
      )
        throw changed();
      const bytes = Buffer.from(JSON.stringify(index));
      if (bytes.length > limits.manifestBytes) throw tooLarge();
      return bytes;
    },
  );
  return { prepared, selectionDigest: job.selectionDigest, included: job.included };
}
