import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import {
  type PersonalExportCategory as Category,
  type PersonalExportExclusion as Exclusion,
  PERSONAL_EXPORT_LIMITS as limits,
} from "../../packages/contracts/src/personal-export";
import { PortableManifest, portablePath } from "../../packages/contracts/src/portable-manifest";

export type ArchiveExpectation = {
  cutoff: string;
  categories: Category[];
  entries: { category: Category; revision: number; content: string; skillPath?: string }[];
  excluded: { reason: Exclusion; count: number }[];
  forbidden: string[];
};
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
function requireMatch(ok: boolean): asserts ok {
  if (!ok) throw new Error("Portable archive verification failed");
}
const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Independent stored ZIP reader for the synthetic Playwright downloads.
 * Verify the entire file including every local header. Only compare bytes
 * in memory, never extract to disk or print the names or the contents. */
function readArchive(zip: Buffer) {
  const end = zip.length - 22;
  requireMatch(
    end >= 0 &&
      zip.length <= limits.bytes &&
      zip.readUInt32LE(end) === 0x06054b50 &&
      zip.readUInt32LE(end + 4) === 0 &&
      zip.readUInt16LE(end + 20) === 0,
  );
  const count = zip.readUInt16LE(end + 10),
    directory = zip.readUInt32LE(end + 16);
  requireMatch(
    count >= 1 &&
      count <= limits.items + 1 &&
      count === zip.readUInt16LE(end + 8) &&
      directory <= end &&
      end - directory === zip.readUInt32LE(end + 12) &&
      end - directory <= limits.directoryBytes,
  );
  const result = new Map<string, Buffer>(),
    seen = new Set<string>();
  let at = directory,
    local = 0,
    previous = Buffer.alloc(0) as Buffer;
  for (let n = 0; n < count; n++) {
    requireMatch(
      at + 46 <= end &&
        local + 30 <= directory &&
        zip.readUInt32LE(at) === 0x02014b50 &&
        zip.readUInt32LE(local) === 0x04034b50,
    );
    const len = zip.readUInt16LE(at + 28),
      size = zip.readUInt32LE(at + 24);
    const flags = zip.readUInt16LE(at + 8);
    requireMatch(
      len > 0 &&
        len <= 512 &&
        size <= limits.itemBytes &&
        local + 30 + len + size <= directory &&
        at + 46 + len <= end,
    );
    requireMatch(
      zip.readUInt16LE(at + 4) === 0x0314 &&
        zip.readUInt16LE(at + 6) === 20 &&
        (flags === 0 || flags === 0x0800) &&
        zip.readUInt16LE(at + 10) === 0 &&
        zip.readUInt16LE(at + 12) === 0 &&
        zip.readUInt16LE(at + 14) === 33 &&
        zip.readUInt32LE(at + 20) === size &&
        zip.readBigUInt64LE(at + 30) === 0n &&
        zip.readUInt32LE(at + 38) === 0o100644 * 65536 &&
        zip.readUInt32LE(at + 42) === local,
    );
    requireMatch(zip.subarray(at + 6, at + 32).equals(zip.subarray(local + 4, local + 30)));
    const raw = zip.subarray(at + 46, at + 46 + len);
    requireMatch(raw.equals(zip.subarray(local + 30, local + 30 + len)) && Buffer.compare(previous, raw) < 0);
    requireMatch(flags !== 0 || raw.every((b) => b < 128));
    previous = raw;
    const path = text.decode(raw);
    requireMatch(portablePath(path) && !seen.has(path.toLowerCase()));
    seen.add(path.toLowerCase());
    const start = local + 30 + len,
      data = zip.subarray(start, start + size);
    requireMatch(crc32(data) === zip.readUInt32LE(at + 16));
    result.set(path, data);
    local = start + size;
    at += 46 + len;
  }
  requireMatch(at === end && local === directory);
  return result;
}

export function verifyPortableArchive(
  zip: Buffer,
  expected: ArchiveExpectation & { bytes: number; sha256: string },
) {
  try {
    requireMatch(zip.length === expected.bytes && sha(zip) === expected.sha256);
    requireMatch(expected.forbidden.every((phrase) => phrase.length > 0 && !zip.includes(phrase)));
    const data = readArchive(zip);
    const raw = data.get("manifest.json");
    requireMatch(!!raw && raw.length <= limits.manifestBytes);
    const manifest = PortableManifest.parse(JSON.parse(text.decode(raw)));
    requireMatch(raw.equals(Buffer.from(JSON.stringify(manifest))));
    data.delete("manifest.json");
    requireMatch(
      manifest.cutoff === expected.cutoff &&
        JSON.stringify(manifest.categories) === JSON.stringify(expected.categories) &&
        JSON.stringify(manifest.excluded) === JSON.stringify(expected.excluded) &&
        manifest.entries.length === data.size &&
        expected.entries.length === data.size,
    );
    const missing = [...expected.entries];
    let i = 0,
      total = 0;
    for (const [path, bytes] of data) {
      const entry = manifest.entries[i++];
      requireMatch(
        !!entry && entry.path === path && entry.bytes === bytes.length && entry.sha256 === sha(bytes),
      );
      const content = text.decode(bytes);
      const match = missing.findIndex(
        (candidate) =>
          candidate.category === entry.category &&
          candidate.revision === entry.revision &&
          candidate.content === content &&
          (entry.category !== "skills" || path === `skills/${entry.localId}/${candidate.skillPath}`),
      );
      requireMatch(match >= 0);
      missing.splice(match, 1);
      total += bytes.length;
    }
    requireMatch(
      missing.length === 0 && total === manifest.totals.bytes && data.size === manifest.totals.entries,
    );
    return { entries: i, bytes: total };
  } catch {
    // Zod and JSON exceptions can carry data. No customer material or
    // filesystem name can reach the Playwright reporter through this check.
    throw new Error("Portable archive verification failed");
  }
}
