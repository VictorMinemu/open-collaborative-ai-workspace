import { readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  canonicalJson,
  FolderApplyOutcome,
  FolderApplyPermit,
  FolderApplyReport,
  FolderGeneration,
  FolderSha256,
  Id,
  FOLDER_LIMITS as L,
  Ok,
} from "@ocw/contracts";
import { z } from "zod";
import type { FolderConnection } from "./commands.js";
import { journalScope, loadJournal } from "./journal.js";
import { FolderLocks } from "./locks.js";
import { FolderFault, sha256 } from "./native.js";
import { reconcileLocked } from "./recovery.js";
import type { FolderRoots } from "./roots.js";
import { loadState, ordered, saveState } from "./state.js";

const Progress = z.strictObject({
  itemId: Id,
  // A rename first publishes the destination, then reserves the source.
  // No later launch has permission to finish the second half by itself.
  writes: z.array(Id).max(2),
  outcome: z.union([FolderApplyOutcome, z.literal("working")]),
});
const Batch = z
  .strictObject({
    pairing: FolderSha256,
    generation: FolderGeneration,
    permit: FolderApplyPermit,
    identity: z.string().min(1),
    actions: z
      .array(Progress)
      .min(1)
      .max(2 * L.nodes),
    notified: z.boolean(),
  })
  .refine((b) => {
    const g = b.generation,
      p = b.permit;
    return (
      g.generation === p.generation &&
      g.originDeviceId === p.originDeviceId &&
      g.preparationId === p.preparationId &&
      p.itemIds.length === b.actions.length &&
      b.actions.every((a, i) => a.itemId === p.itemIds[i]) &&
      new Set(b.actions.flatMap((a) => a.writes)).size ===
        b.actions.reduce((total, a) => total + a.writes.length, 0)
    );
  });
export type ApplicationBatch = z.infer<typeof Batch>;
export type Progress = z.infer<typeof Progress>;
export function pairingDigest(roots: FolderRoots) {
  return sha256(canonicalJson(roots.pairing));
}
function file(b: ApplicationBatch) {
  return "apply-" + b.pairing + "-" + b.permit.selectionId + ".json";
}
export function writeBatch(vault: string, batch: ApplicationBatch) {
  return saveState(vault, file(batch), Batch.parse(batch));
}
export function serializedBatch<T>(vault: string, batch: ApplicationBatch, work: () => Promise<T>) {
  return ordered(join(vault, file(batch)), work);
}

export function reportOf(b: ApplicationBatch) {
  const { preparationId, generation, originDeviceId, digest, resultId, selectionId } = b.permit;
  return FolderApplyReport.parse({
    ...(b.permit.reviewRevision ? { reviewRevision: b.permit.reviewRevision } : {}),
    preparationId,
    generation,
    originDeviceId,
    digest,
    receipt: {
      resultId,
      selectionId,
      generation,
      items: b.actions.map(({ itemId, outcome }) => ({ itemId, outcome })),
    },
  });
}
export async function acknowledgeBatch(vault: string, link: FolderConnection, batch: ApplicationBatch) {
  if (!link.current()) throw new FolderFault("offline");
  const report = reportOf(batch);
  Ok.parse(await link.request("results/" + batch.permit.resultId + "/applied", report));
  if (!link.current()) throw new FolderFault("offline");
  await writeBatch(vault, { ...batch, notified: true });
}

/** Determine the outcome of a lost publication from the independent
 * conditional writer journal. Never execute the selection during replay. */
async function interrupted(locks: FolderLocks, roots: FolderRoots, b: ApplicationBatch, action: Progress) {
  const g = b.generation;
  if (!action.writes.length) return "pending" as const;
  return locks.exclusive(g, async (record, volume, lock, held) => {
    if (record.identity !== b.identity || volume.identity !== b.identity) throw new FolderFault("stale");
    let completed = 0;
    for (const id of action.writes) {
      const j = await loadJournal(locks.vault, id);
      if (!j) return completed ? ("conflict" as const) : ("pending" as const);
      if (
        j.scope !== journalScope(roots.pairing, g.folderId) ||
        j.id !== id ||
        j.rootIdentity !== volume.identity ||
        j.vaultIdentity !== volume.vaultIdentity
      )
        throw new FolderFault("stale");
      lock.assertHeld();
      if (j.phase !== "receipted") {
        if (held?.status !== "released" || held.owner.preparationId !== g.preparationId)
          return "conflict" as const;
        if ((await reconcileLocked(volume, locks.vault, j)) !== "applied") return "conflict" as const;
      }
      completed++;
    }
    return "applied" as const;
  });
}
export async function flushFolderApplications(roots: FolderRoots, link: FolderConnection, resultId?: string) {
  const locks = new FolderLocks(roots),
    vault = locks.vault;
  const pairing = pairingDigest(roots),
    prefix = "apply-" + pairing + "-";
  const names = await readdir(vault).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return [];
    throw new FolderFault("io");
  });
  if (names.length > 8192) throw new FolderFault("limit");
  let failure = false;
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
    await ordered(join(vault, name), async () => {
      const batch = await loadState(vault, name, Batch),
        g = batch?.generation;
      if (
        !batch ||
        !g ||
        batch.pairing !== pairing ||
        file(batch) !== name ||
        g.organizationId !== roots.pairing.organizationId ||
        g.ownerId !== roots.pairing.ownerId ||
        g.originDeviceId !== roots.pairing.deviceId
      )
        throw new FolderFault("stale");
      if (batch.notified || (resultId && batch.permit.resultId !== resultId)) return;
      for (const action of batch.actions) {
        if (action.outcome !== "working") continue;
        action.outcome = await interrupted(locks, roots, batch, action);
        await writeBatch(vault, batch);
      }
      await acknowledgeBatch(vault, link, batch);
    }).catch(() => {
      failure = true;
    });
  }
  if (failure) throw new FolderFault("offline");
}
