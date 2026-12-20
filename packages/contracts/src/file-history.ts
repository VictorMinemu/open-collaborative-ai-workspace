import { z } from "zod";
import { Id, IsoDateTime } from "./common";
import { SandboxFilePath } from "./sandbox";
export const SAVED_REVISION_LIMITS = { versions: 50, days: 90 } as const;
export const SNAPSHOT_LIMITS = {
  turns: 30,
  days: 7,
  bytes: 200 * 1024 * 1024,
  turnBytes: 25 * 1024 * 1024,
  copyBytes: 1024 * 1024,
  entries: 20000,
} as const;
export const SNAPSHOT_SKIP_DIRS = [
  ".git",
  "node_modules",
  ".venv",
  "__pycache__",
  "dist",
  "build",
  ".cache",
] as const;
export const FILE_HISTORY_REFUSAL_CODES = [
  "file_not_found",
  "version_conflict",
  "snapshot_expired",
  "no_copy",
  "too_large",
  "update_pending",
  "unavailable",
] as const;
const Version = z.int().positive();
const Digest = z.string().regex(/^[a-f0-9]{64}$/);
export const SavedFileRevision = z.strictObject({
  version: Version,
  bytes: z.int().nonnegative(),
  sha256: Digest,
  createdAt: IsoDateTime,
  added: z.int().nonnegative(),
  removed: z.int().nonnegative(),
});
export type SavedFileRevision = z.infer<typeof SavedFileRevision>;
export const SavedRevisionsAnswer = z.strictObject({
  revisions: z.array(SavedFileRevision),
  nextCursor: Version.nullable(),
});
export const SavedRevisionText = z.strictObject({ version: Version, content: z.string() });
export const SavedRestoreRequest = z.strictObject({
  version: Version,
  ifVersion: Version,
  acknowledgeSecrets: z.boolean().optional(),
});
export type SavedRestoreRequest = z.infer<typeof SavedRestoreRequest>;
export const SandboxTurnChange = z.strictObject({
  path: SandboxFilePath,
  oldPath: SandboxFilePath.optional(),
  kind: z.enum(["added", "modified", "deleted", "renamed"]),
  hasCopy: z.boolean(),
  before: z.int().nonnegative().optional(),
  after: z.int().nonnegative().optional(),
  sha256: Digest.nullable(),
});
export type SandboxTurnChange = z.infer<typeof SandboxTurnChange>;
export const SandboxTurnsAnswer = z.strictObject({
  turns: z
    .array(
      z.strictObject({
        eventId: Id,
        createdAt: IsoDateTime,
        count: z.int().nonnegative(),
        change: SandboxTurnChange.optional(),
      }),
    )
    .max(SNAPSHOT_LIMITS.turns),
});
export const SandboxTurnChangesAnswer = z.strictObject({
  changes: z.array(SandboxTurnChange).max(SNAPSHOT_LIMITS.entries),
  expired: z.boolean(),
});
export const SandboxRestoreRequest = z
  .strictObject({
    paths: z.array(SandboxFilePath).min(1).max(50),
    ifSha: z.record(SandboxFilePath, Digest.nullable()),
  })
  .refine(
    ({ paths, ifSha }) =>
      new Set(paths).size === paths.length &&
      Object.keys(ifSha).length === paths.length &&
      paths.every((path) => Object.hasOwn(ifSha, path)),
  );
export type SandboxRestoreRequest = z.infer<typeof SandboxRestoreRequest>;
