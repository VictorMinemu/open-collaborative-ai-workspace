import { lstat, readdir, statfs } from "node:fs/promises";
import { join } from "node:path";
import {
  canonicalJson,
  FOLDER_LIMITS,
  FolderBefore,
  FolderMode,
  FolderPath,
  FolderSha256,
  folderTextAllowed,
} from "@ocw/contracts";
import { z } from "zod";
import { FolderFault, sha256 } from "./native.js";
import type { FolderPairing } from "./roots.js";
import { loadState, saveState } from "./state.js";

export const journalScope = (pairing: FolderPairing, folderId: string) =>
  sha256(canonicalJson({ pairing, folderId }));
export const LocalChange = z
  .strictObject({
    id: z.uuid(),
    path: FolderPath,
    before: FolderBefore,
    text: z
      .string()
      .refine((t) => folderTextAllowed(t))
      .nullable(),
    mode: FolderMode.optional(),
    beforeMode: FolderMode.optional(),
    scope: FolderSha256.optional(),
    identity: z.string().optional(),
    parent: z.string().optional(),
  })
  .refine((c) => c.before.kind === "existing" || c.text !== null);
export type LocalChange = z.infer<typeof LocalChange>;
export const Journal = z.strictObject({
  id: z.uuid(),
  path: FolderPath,
  scope: FolderSha256.optional(),
  rootIdentity: z.string(),
  vaultIdentity: z.string(),
  parent: z.string(),
  request: FolderSha256,
  before: FolderBefore,
  oldIdentity: z.string().nullable(),
  oldMode: FolderMode.nullable(),
  candidate: z.string().nullable(),
  after: FolderSha256.nullable(),
  mode: FolderMode,
  createdAt: z.string(),
  phase: z.enum(["intent", "staged", "reserved", "published", "restored", "conflict", "receipted"]),
});
export type Journal = z.infer<typeof Journal>;
export const journalName = (id: string) => "edit-" + z.uuid().parse(id) + ".json";
export const loadJournal = (dir: string, id: string) => loadState(dir, journalName(id), Journal);
export const recordStep = async (dir: string, journal: Journal, phase: Journal["phase"]) => {
  await saveState(dir, journalName(journal.id), Journal.parse({ ...journal, phase }));
  journal.phase = phase;
};

export async function reserveSpace(dir: string, extra: number) {
  const free = await statfs(dir);
  if (free.bavail * free.bsize < extra + 1024 * 1024) throw new FolderFault("limit");
  let size = extra;
  const entries = await readdir(dir);
  if (entries.length > 8192) throw new FolderFault("limit");
  for (const name of entries) {
    const info = await lstat(join(dir, name));
    // A crash or a losing exclusive directory move may leave an empty,
    // owner-only staged directory. Never traverse an arbitrary directory.
    const slot = /^([0-9a-f-]{36})\.dir$/.exec(name)?.[1];
    if (slot && info.isDirectory() && !(info.mode & 0o077) && info.uid === process.getuid?.()) {
      const j = await loadJournal(dir, slot);
      if (j?.before.kind !== "absent" || j.id !== slot || (await readdir(join(dir, name))).length)
        throw new FolderFault("unsupported");
    } else if (!info.isFile() || info.nlink !== 1) throw new FolderFault("unsupported");
    size += Math.max(4096, info.size);
    if (size > FOLDER_LIMITS.capacity) throw new FolderFault("limit");
  }
}
