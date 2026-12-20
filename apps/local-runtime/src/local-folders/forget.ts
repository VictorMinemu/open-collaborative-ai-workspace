import { join } from "node:path";
import {
  canonicalJson,
  FolderForgetGrant,
  type FolderGeneration,
  FolderSha256,
  Id,
  Ok,
  sameFolderGeneration,
} from "@ocw/contracts";
import { FolderExportStart } from "@ocw/contracts/folder-native";
import { z } from "zod";
import { openBaseline } from "./capture.js";
import type { FolderConnection } from "./commands.js";
import { type FolderLocks, releaseFile, verifyRelease } from "./locks.js";
import { FolderFault, sha256 } from "./native.js";
import { resultFilename } from "./result.js";
import { ImageIdentity, pinImage, retireImage } from "./retire-image.js";
import { loadState, ordered, saveState } from "./state.js";

const Cleanup = z.strictObject({
  digest: FolderSha256,
  images: z.array(ImageIdentity).max(5),
  retired: z.boolean(),
});
function ensure(value: unknown): asserts value {
  if (!value) throw new FolderFault("stale");
}
function names(g: FolderForgetGrant) {
  const key = "baseline-" + Id.parse(g.generation.preparationId);
  return {
    image: key + ".image",
    release: releaseFile(g.generation),
    evidence: key + ".json",
    result: resultFilename(g.generation),
    permit: "export-" + Id.parse(g.startId) + ".json",
  };
}
async function pinOriginal(dir: string, ticket: FolderForgetGrant, identity: string) {
  const files = names(ticket);
  const source = await pinImage(dir, files.image),
    evidence = await pinImage(dir, files.evidence);
  if (source) ensure(source.pin.sha256 === ticket.sourceSha256);
  if (evidence) {
    const baseline = await openBaseline(dir, ticket.generation.preparationId);
    ensure(
      baseline.identity === identity &&
        baseline.baseline === ticket.baseline &&
        baseline.sha256 === ticket.sourceSha256,
    );
  }
  const release = await pinImage(dir, files.release);
  if (release) verifyRelease(release.bytes, ticket.generation, identity, ticket.baseline);
  const result = await pinImage(dir, files.result);
  if (result) ensure(result.pin.sha256 === ticket.resultSha256);
  const permit = await pinImage(dir, files.permit);
  if (permit) {
    const { intent } = z
      .strictObject({
        intent: FolderExportStart,
        sourceDigest: FolderSha256,
        rootDigest: FolderSha256,
        confirmedAt: z.int().positive(),
      })
      .parse(JSON.parse(permit.bytes.toString("utf8")));
    ensure(
      intent.folderId === ticket.generation.folderId &&
        intent.originDeviceId === ticket.generation.originDeviceId &&
        intent.startId === ticket.startId &&
        intent.baseline === ticket.baseline &&
        intent.sha256 === ticket.sourceSha256,
    );
  }
  return [result, evidence, source, permit, release].flatMap((r) => (r ? [r.pin] : []));
}

/** Retire only inert, digest-checked images in this pairing's own vault.
 * Even after a newer generation, never inspect or modify the working files,
 * recovery inodes, Apply journals or the high-water mark. */
export async function forgetOriginImages(
  locks: FolderLocks,
  link: FolderConnection,
  cmd: { generation: FolderGeneration; operationId: string },
) {
  const { generation: g, operationId: id } = cmd;
  const route = "forget/" + Id.parse(id) + "/";
  const grant = FolderForgetGrant.parse(await link.request(route + "grant", { generation: g }));
  ensure(link.current() && grant.forgetId === id && sameFolderGeneration(grant.generation, g));
  const vault = locks.vault,
    name = "forgotten-" + g.preparationId + ".json";
  const digest = sha256(canonicalJson(grant));
  await ordered(join(vault, "return-" + g.preparationId), async () => {
    const prior = await loadState(vault, name, Cleanup);
    if (prior) ensure(prior.digest === digest);
    if (prior?.retired) return;
    await locks.exclusive(g, async (_record, volume, lock, held) => {
      ensure(
        held &&
          held.owner.organizationId === g.organizationId &&
          held.owner.originDeviceId === g.originDeviceId &&
          held.owner.ownerId === g.ownerId &&
          held.owner.folderId === g.folderId &&
          (held.owner.generation > g.generation ||
            (held.status === "released" &&
              held.owner.generation === g.generation &&
              held.owner.preparationId === g.preparationId &&
              held.owner.serviceDeviceId === g.serviceDeviceId &&
              held.sessionId === (g.phase === "execution" ? g.sessionId : null) &&
              (held.baseline === null || held.baseline === grant.baseline))),
      );
      const images = prior?.images ?? (await pinOriginal(vault, grant, volume.identity));
      ensure(link.current());
      lock.assertHeld();
      if (!prior) await saveState(vault, name, Cleanup.parse({ digest, images, retired: false }));
      for (const pin of images) {
        ensure(Object.values(names(grant)).includes(pin.name));
        lock.assertHeld();
        await retireImage(vault, pin);
      }
      await saveState(vault, name, { digest, images: [], retired: true });
    });
  });
  ensure(link.current());
  Ok.parse(await link.request(route + "forgotten", grant));
  return true;
}
