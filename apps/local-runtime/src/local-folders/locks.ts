import { join } from "node:path";
import {
  canonicalJson,
  type FolderGeneration,
  FolderPreparation,
  type FolderReleaseGrant,
  FolderSha256,
} from "@ocw/contracts";
import { z } from "zod";
import { FolderFault, type FolderVolume, sha256 } from "./native.js";
import type { FolderRoots, RootRecord } from "./roots.js";
import { loadState, ordered, saveState } from "./state.js";
import type { FolderLock } from "./writer.js";

const Record = z.strictObject({
  owner: FolderPreparation,
  identity: z.string().min(1),
  status: z.enum(["frozen", "released"]),
  baseline: FolderSha256.nullable(),
  revision: z.int().positive(),
  sessionId: z.uuid().nullable(),
});
type OriginFence = z.infer<typeof Record>;
function file(identity: string) {
  return "fence-" + sha256(identity) + ".json";
}
function state(vault: string, identity: string) {
  return loadState(vault, file(identity), Record);
}
function initial(g: FolderGeneration) {
  const { organizationId, ownerId, originDeviceId, serviceDeviceId, folderId, preparationId, generation } = g;
  return FolderPreparation.parse({
    phase: "preparation",
    organizationId,
    ownerId,
    originDeviceId,
    serviceDeviceId,
    folderId,
    preparationId,
    generation,
  });
}
function matches(s: OriginFence, g: FolderGeneration) {
  const key = initial(g),
    was = s.owner;
  return (
    (Object.keys(key) as (keyof typeof key)[]).every((k) => was[k] === key[k]) &&
    (s.sessionId === null || (g.phase === "execution" && g.sessionId === s.sessionId))
  );
}
export const releaseFile = (g: FolderGeneration) => "release-" + z.uuid().parse(g.preparationId) + ".json";
export function verifyRelease(bytes: Buffer, g: FolderGeneration, identity: string, baseline: string) {
  const saved = Record.parse(JSON.parse(bytes.toString("utf8")));
  if (!releasedFor(saved, g, identity) || saved.baseline !== baseline) throw new FolderFault("stale");
}
function releasedFor(held: OriginFence, g: FolderGeneration, identity: string) {
  return (
    held.status === "released" &&
    held.identity === identity &&
    !!held.baseline &&
    matches(held, g) &&
    held.sessionId === (g.phase === "execution" ? g.sessionId : null)
  );
}
/** Check only under the helper's kernel lock. A crash releases the OS lock but
 * never the source fence. An expired heartbeat cannot make this root writable. */
export async function assertWriterClear(vault: string, identity: string) {
  const previous = await state(vault, identity);
  if (previous && (previous.identity !== identity || previous.status !== "released"))
    throw new FolderFault("busy");
}

type Critical<T> = (
  record: RootRecord,
  volume: FolderVolume,
  lock: FolderLock,
  previous: OriginFence | null,
) => Promise<T>;
export class FolderLocks {
  readonly vault: string;
  constructor(private readonly roots: FolderRoots) {
    this.vault = join(roots.directory, "vault");
  }
  async assertAvailable(folderId: string) {
    const record = (await this.roots.list()).find((r) => r.folderId === folderId);
    if (!record) throw new FolderFault("denied");
    return assertWriterClear(this.vault, record.identity);
  }
  exclusive<T>(g: FolderGeneration, work: Critical<T>) {
    const { ownerId, organizationId, deviceId } = this.roots.pairing;
    if (g.ownerId !== ownerId || g.organizationId !== organizationId || g.originDeviceId !== deviceId)
      return Promise.reject(new FolderFault("denied"));
    return ordered(join(this.roots.directory, g.folderId), async () => {
      const { record, volume } = await this.roots.pinFolderRoot(g.folderId);
      const lock = await volume.lock();
      try {
        const previous = await state(this.vault, volume.identity);
        if (previous && previous.identity !== volume.identity) throw new FolderFault("stale");
        lock.assertHeld();
        return await work(record, volume, lock, previous);
      } finally {
        await lock.release();
      }
    });
  }
  async freeze(
    g: FolderGeneration,
    revision: number,
    baseline: string,
    verify: (v: FolderVolume, lock: FolderLock) => Promise<boolean>,
  ) {
    if (g.phase !== "preparation" || !FolderSha256.safeParse(baseline).success)
      throw new FolderFault("invalid");
    return this.exclusive(g, async (record, volume, lock, previous) => {
      if (record.revoked || record.pendingSync || record.revision !== revision)
        throw new FolderFault("stale");
      if (
        previous &&
        (previous.status === "released"
          ? previous.owner.generation >= g.generation
          : !matches(previous, g) || previous.baseline !== baseline || previous.revision !== revision)
      )
        throw new FolderFault("busy");
      if (!(await verify(volume, lock))) throw new FolderFault("conflict");
      await volume.check();
      const fresh = (await this.roots.pinFolderRoot(g.folderId)).record;
      if (fresh.nonce !== record.nonce || fresh.revision !== revision || fresh.pendingSync || fresh.revoked)
        throw new FolderFault("stale");
      lock.assertHeld();
      await saveState(
        this.vault,
        file(volume.identity),
        Record.parse({
          identity: volume.identity,
          owner: g,
          baseline,
          status: "frozen",
          revision,
          sessionId: null,
        }),
      );
      lock.assertHeld();
    });
  }
  /** Only the authenticated release command calls this. It can beat a delayed
   * freeze after a never-dispatched cancellation. Keep a high-water mark then too. */
  release(g: FolderGeneration, grant?: FolderReleaseGrant, current: () => boolean = () => true) {
    return this.exclusive(g, async (record, volume, lock, previous) => {
      if (
        previous &&
        !matches(previous, g) &&
        (previous.status !== "released" || previous.owner.generation >= g.generation)
      )
        throw new FolderFault("stale");
      const same = !!previous && matches(previous, g);
      if (
        grant &&
        ((grant.requiresFreeze && !same) ||
          (same &&
            previous.baseline !== null &&
            (previous.revision !== grant.revision || previous.baseline !== grant.baseline)) ||
          (grant.requiresFreeze && !previous?.baseline))
      )
        throw new FolderFault("stale");
      if (!current()) throw new FolderFault("offline");
      if (same && previous.status === "released") return;
      lock.assertHeld();
      const released = Record.parse({
        identity: volume.identity,
        owner: initial(g),
        baseline: same ? previous.baseline : null,
        status: "released",
        revision: same ? previous.revision : record.revision,
        sessionId: g.phase === "execution" ? g.sessionId : null,
      });
      // Keep the historical receipt until its inert baseline is retired. Write it
      // first so a crash can leave only an active fence, never a missing proof.
      if (released.baseline) {
        await saveState(this.vault, releaseFile(g), released);
        if (!current()) throw new FolderFault("offline");
        lock.assertHeld();
      }
      await saveState(this.vault, file(volume.identity), released);
      lock.assertHeld();
    });
  }
  /** A review may outlive its generation. Bind every preview to the latest
   * released fence and invalidate it as soon as another writer intervenes. */
  apply<T>(
    g: FolderGeneration,
    work: (
      record: RootRecord,
      volume: FolderVolume,
      lock: FolderLock,
      held: OriginFence,
      highWater: string,
    ) => Promise<T>,
  ) {
    return this.exclusive(g, async (record, volume, lock, previous) => {
      if (
        record.revoked ||
        record.pendingSync ||
        !previous ||
        previous.status !== "released" ||
        previous.owner.generation < g.generation ||
        previous.owner.folderId !== g.folderId ||
        previous.owner.ownerId !== g.ownerId ||
        previous.owner.organizationId !== g.organizationId ||
        previous.owner.originDeviceId !== g.originDeviceId
      )
        throw new FolderFault("stale");
      const held =
        previous.owner.generation === g.generation
          ? previous
          : await loadState(this.vault, releaseFile(g), Record);
      if (!held || !releasedFor(held, g, volume.identity)) throw new FolderFault("stale");
      lock.assertHeld();
      return work(record, volume, lock, held, sha256(canonicalJson(previous)));
    });
  }
}
