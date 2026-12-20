import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { decodeFolderText } from "@ocw/contracts";
import { type Journal, loadJournal, recordStep } from "./journal.js";
import { FolderFault, type FolderVolume, sha256 } from "./native.js";
import { commitFolderChange, type FolderLock, readCurrent, type WriteOutcome } from "./writer.js";

export async function reconcileLocked(fs: FolderVolume, dir: string, j: Journal): Promise<WriteOutcome> {
  if (j.rootIdentity !== fs.identity || j.vaultIdentity !== fs.vaultIdentity) throw new FolderFault("stale");
  if (j.phase === "receipted") return "applied";
  if (j.phase === "conflict" || j.phase === "restored") return "conflict";
  const live = await readCurrent(fs, j.path);
  if (
    (live &&
      j.candidate &&
      live.identity === j.candidate &&
      j.after === live.sha256 &&
      j.mode === live.mode) ||
    (!live && j.after === null && j.phase === "published")
  ) {
    await recordStep(dir, j, "receipted");
    return "applied";
  }
  if (!live && j.oldIdentity) {
    const saved = await fs.recovery(j.id).catch((error: unknown) => {
      if (error instanceof FolderFault && error.code === "missing") return null;
      throw error;
    });
    if (saved && saved.identity === j.oldIdentity) {
      try {
        await fs.restore(j.path, j.id, saved.identity, j.parent);
        await recordStep(dir, j, "restored");
        return "conflict";
      } catch (e) {
        if (!(e instanceof FolderFault) || e.code !== "conflict") throw e;
      }
    }
  }
  await recordStep(dir, j, "conflict");
  return "conflict";
}
export async function reconcileFolderChange(fs: FolderVolume, dir: string, id: string) {
  const lock = await fs.lock();
  try {
    const journal = await loadJournal(dir, id);
    if (!journal) throw new FolderFault("missing");
    return await reconcileLocked(fs, dir, journal);
  } finally {
    await lock.release();
  }
}
export async function recoverRoot(fs: FolderVolume, dir: string) {
  const lock = await fs.lock();
  try {
    for (const name of await readdir(dir)) {
      const id = /^edit-([a-f0-9-]{36})\.json$/.exec(name)?.[1];
      if (!id) continue;
      const journal = await loadJournal(dir, id);
      if (journal?.rootIdentity === fs.identity) await reconcileLocked(fs, dir, journal);
    }
  } finally {
    await lock.release();
  }
}
export async function saveRecoveryCopy(
  fs: FolderVolume,
  dir: string,
  id: string,
  path: string,
  digest: string,
  permit: () => Promise<boolean>,
  options?: { lock: FolderLock; scope: string; parent: string; check: () => boolean },
) {
  const j = await loadJournal(dir, id);
  if (
    !j ||
    j.id !== id ||
    (options && j.scope !== options.scope) ||
    j.rootIdentity !== fs.identity ||
    j.vaultIdentity !== fs.vaultIdentity
  )
    throw new FolderFault("denied");
  const item = await fs.recovery(id);
  const text = decodeFolderText(item.bytes);
  if (text === null || item.identity !== j.oldIdentity || sha256(item.bytes) !== digest)
    throw new FolderFault("stale");
  return commitFolderChange(
    fs,
    dir,
    {
      id: randomUUID(),
      path,
      before: { kind: "absent" },
      text,
      mode: 0o600,
      ...(options ? { scope: options.scope, parent: options.parent } : {}),
    },
    async () => {
      if (!(await permit())) return false;
      const fresh = await fs.recovery(id);
      return fresh.identity === item.identity && sha256(fresh.bytes) === digest;
    },
    options ? { lock: options.lock, createParents: path.includes("/"), check: options.check } : undefined,
  );
}
