import { z } from "zod";
import {
  PERSONAL_EXPORT_LIMITS as limits,
  PersonalExportCategories,
  PersonalExportCategory,
  PersonalExportExclusions,
} from "./personal-export";
import { ReviewDigest, ReviewRevision } from "./review-receipt";
import { isSkillPath } from "./skills";

const utf8 = new TextEncoder();
const reserved = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu;
export function portablePath(path: string): boolean {
  if (
    !path ||
    path !== path.normalize("NFC") ||
    utf8.encode(path).length > 512 ||
    path.includes("\\") ||
    /[\p{C}\p{Zl}\p{Zp}<>:"|?*]/u.test(path)
  )
    return false;
  return path
    .split("/")
    .every(
      (s) =>
        s.length > 0 &&
        !s.startsWith(".") &&
        s.trim() === s &&
        !s.endsWith(".") &&
        !reserved.test(s) &&
        utf8.encode(s).length <= 255,
    );
}
const textFile = /\.(?:md|txt|json|csv|tsv)$/u;
export const PortableEntry = z
  .strictObject({
    category: PersonalExportCategory,
    localId: z.string().regex(/^(?!000000)[0-9]{6}$/),
    revision: ReviewRevision,
    path: z.string().max(512).refine(portablePath),
    bytes: z.int().nonnegative().max(limits.itemBytes),
    sha256: ReviewDigest,
  })
  .refine(({ category, localId, path }) => {
    const base = `${category}/${localId}`;
    switch (category) {
      case "memory":
        return path === `${base}.md`;
      case "tasks":
        return path === `${base}.json`;
      case "files":
        return path.startsWith(`${base}.`) && /^\.(?:md|txt|json|csv|tsv)$/u.test(path.slice(base.length));
      case "skills":
        return path.startsWith(`${base}/`) && isSkillPath(path.slice(base.length + 1)) && textFile.test(path);
    }
  });
export type PortableEntry = z.infer<typeof PortableEntry>;
export const PortableManifest = z
  .strictObject({
    version: z.literal(1),
    encoding: z.literal("UTF-8"),
    cutoff: z.iso.datetime(),
    categories: PersonalExportCategories,
    entries: z.array(PortableEntry).max(limits.items),
    excluded: PersonalExportExclusions,
    totals: z.strictObject({
      entries: z.int().min(0).max(limits.items),
      bytes: z.int().min(0).max(limits.bytes),
    }),
  })
  .refine((manifest) => {
    const { entries, totals, categories } = manifest;
    if (totals.entries !== entries.length || totals.bytes !== entries.reduce((sum, e) => sum + e.bytes, 0))
      return false;
    const names = new Set<string>(),
      ids = new Map<string, PortableEntry>();
    for (const entry of entries) {
      const key = entry.path.toLowerCase();
      if (!categories.includes(entry.category) || names.has(key)) return false;
      const old = ids.get(entry.localId);
      if (
        old &&
        (entry.category !== "skills" || old.category !== "skills" || old.revision !== entry.revision)
      )
        return false;
      names.add(key);
      ids.set(entry.localId, entry);
    }
    return utf8.encode(JSON.stringify(manifest)).length <= limits.manifestBytes;
  }, "Manifest totals, paths or categories do not match");
export type PortableManifest = z.infer<typeof PortableManifest>;
