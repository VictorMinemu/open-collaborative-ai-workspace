import { lstat } from "node:fs/promises";
import { join } from "node:path";
import {
  canonicalJson,
  FolderCleanupGrant,
  type FolderGeneration,
  FolderSha256,
  type FolderStopProof,
  Id,
  Ok,
  sameFolderGeneration,
} from "@ocw/contracts";
import { z } from "zod";
import type { FolderConnection } from "./commands.js";
import { FolderFault, retirePrivateCopy, sha256 } from "./native.js";
import { decodeFolderResult, resultFilename } from "./result.js";
import { ImageIdentity, pinImage, retireImage } from "./retire-image.js";
import { type FolderStages, fenceKey } from "./stage.js";
import { loadState, saveState } from "./state.js";
import { readStopped } from "./stop.js";

const Retirement = z.strictObject({
  digest: FolderSha256,
  phase: z.enum(["retiring", "retired"]),
  images: z.array(ImageIdentity).max(2),
  copy: z
    .strictObject({ nonce: Id, identity: z.string().min(1), vaultIdentity: z.string().min(1) })
    .nullable(),
});
type Retirement = z.infer<typeof Retirement>;
function ensure(ok: unknown): asserts ok {
  if (!ok) throw new FolderFault("stale");
}
async function missing(path: string) {
  try {
    await lstat(path);
    return false;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw e;
  }
}
async function plan(
  stages: FolderStages,
  ticket: FolderCleanupGrant,
  stop: FolderStopProof,
): Promise<Retirement> {
  const g = ticket.generation,
    a = ticket.authorization,
    { closure, state } = stop.evidence;
  const record = await stages.examine(g);
  const source = await pinImage(stages.incoming, stages.filename(g));
  const result = await pinImage(stages.incoming, resultFilename(g));
  let copy: Retirement["copy"] = null;
  if (record) {
    const { grant, identity, vaultIdentity, nonce } = record;
    ensure(
      grant.revision === closure.revision &&
        grant.stageId === closure.stageId &&
        grant.baseline === closure.baseline,
    );
    ensure(!source || source.pin.sha256 === grant.sha256);
    if (identity && vaultIdentity) copy = { identity, vaultIdentity, nonce };
    else ensure(!identity && !vaultIdentity && (await missing(join(stages.directory, "copies", nonce))));
  } else ensure(state === "absent" && !source && !result);
  if (state === "staged") ensure(copy && source && record?.status === "staged");
  if (state === "partial") ensure(a.kind === "discard");
  const sealed = result ? await decodeFolderResult(result.bytes, closure.baseline) : null;
  if (a.kind === "handoff") {
    ensure((state === "staged" && sealed) || (state === "absent" && !sealed));
    const content = sealed
      ? { sha256: sealed.sha256, bytes: sealed.image.length, manifestSha256: sealed.manifestSha256 }
      : null;
    ensure(a.digest === sha256(canonicalJson({ stop, handoffId: a.handoffId, content })));
  }
  return Retirement.parse({
    digest: sha256(canonicalJson(ticket)),
    phase: "retiring",
    copy,
    images: [source, result].flatMap((item) => (item ? [item.pin] : [])),
  });
}

/** Cleanup authority is tied to the release and to the local signed proof.
 * The retirement journal pins the exact physical objects before the first
 * removal. Once retired, a replay can only finish the fence or send the ack. */
export async function cleanupFolderGeneration(
  stages: FolderStages,
  link: FolderConnection,
  cmd: { operationId: string; generation: FolderGeneration },
  quiesce: () => Promise<boolean>,
) {
  const { generation: g, operationId: id } = cmd;
  const path = "cleanup/" + Id.parse(id) + "/",
    key = fenceKey(g);
  ensure(link.current());
  const ticket = FolderCleanupGrant.parse(await link.request(path + "grant", { generation: g }));
  ensure(link.current() && ticket.cleanupId === id && sameFolderGeneration(ticket.generation, g));
  await stages.drainStage(g);
  await stages.serialize(g, async () => {
    const name = "cleanup-" + Id.parse(g.preparationId) + ".json";
    const before = await loadState(stages.journal, name, Retirement);
    const state = await stages.fence.read(key);
    const stop = await readStopped(stages, g);
    ensure(
      stop &&
        stop.evidence.closure.stopId === ticket.stopId &&
        sha256(canonicalJson(stop)) === ticket.stopDigest,
    );
    if (before) ensure(before.digest === sha256(canonicalJson(ticket)));
    if (before?.phase === "retired" && state && state.generation > g.generation) return;
    ensure(
      state &&
        state.generation === key.generation &&
        state.preparationId === key.preparationId &&
        state.folderId === key.folderId &&
        state.sessionId === (g.phase === "execution" ? g.sessionId : undefined),
    );
    if (before?.phase !== "retired") {
      ensure(state.status === "stopped" && (await quiesce()));
      const r = before ?? (await plan(stages, ticket, stop));
      ensure(link.current());
      if (!before) await saveState(stages.journal, name, r);
      if (r.copy)
        await retirePrivateCopy(
          stages.helper,
          stages.directory,
          r.copy.nonce,
          r.copy.identity,
          r.copy.vaultIdentity,
        );
      for (const image of r.images) {
        ensure(image.name === stages.filename(g) || image.name === resultFilename(g));
        await retireImage(stages.incoming, image);
      }
      await saveState(stages.journal, name, { ...r, phase: "retired" });
    }
    if (state.status !== "released") await stages.fence.release(key);
  });
  ensure(link.current());
  Ok.parse(await link.request(path + "cleaned", ticket));
  return true;
}
