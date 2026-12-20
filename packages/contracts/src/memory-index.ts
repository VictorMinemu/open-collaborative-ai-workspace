import { z } from "zod";
import { Id } from "./common";
import { GrowthDigest } from "./learning";
import { MemoryContent, MemoryFile, MemoryFolder, MemoryPath, MemorySpill } from "./memory";

export const MemoryIndexCursor = z.string().regex(/^[a-f0-9]{64}$/u);
export const MemoryIndexEntry = z
  .strictObject({
    kind: z.enum(["file", "folder", "person"]),
    path: MemoryPath,
    label: z.string().min(1).max(255),
    personId: Id.optional(),
  })
  .refine((value) =>
    value.kind === "folder"
      ? !value.personId && /^[^/]+\/INDEX\.md$/u.test(value.path)
      : !value.path.includes("/") &&
        (value.kind === "person"
          ? value.personId !== undefined && value.path.toLowerCase() === `${value.personId}.md`
          : !value.personId),
  );
export type MemoryIndexEntry = z.infer<typeof MemoryIndexEntry>;
export const MemoryIndexPage = z
  .strictObject({
    folder: z.union([z.literal(""), MemoryFolder]),
    entries: z.array(MemoryIndexEntry).max(50),
    cursor: MemoryIndexCursor.nullable(),
  })
  .refine((page) => new TextEncoder().encode(JSON.stringify(page)).length <= 8192);
export type MemoryIndexPage = z.infer<typeof MemoryIndexPage>;

export const MemoryIndexQuery = z.strictObject({
  folder: z.union([z.literal(""), MemoryFolder]).default(""),
  cursor: MemoryIndexCursor.optional(),
});
export type MemoryIndexQuery = z.infer<typeof MemoryIndexQuery>;
const expectedVersion = z.number().int().positive();
export const GrowthOrganize = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("preview"), expectedVersion }),
  z.strictObject({ action: z.literal("confirm"), expectedVersion, digest: GrowthDigest }),
]);
export type GrowthOrganize = z.infer<typeof GrowthOrganize>;
export const GrowthOrganizeResult = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("preview"),
    digest: GrowthDigest,
    expectedVersion,
    head: MemoryContent,
    spill: MemorySpill,
    shared: z.boolean(),
  }),
  z.strictObject({ kind: z.literal("saved"), file: MemoryFile }),
  z.strictObject({ kind: z.literal("proposed"), approvalId: Id }),
]);
export type GrowthOrganizeResult = z.infer<typeof GrowthOrganizeResult>;
