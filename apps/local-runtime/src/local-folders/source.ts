import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  canonicalJson,
  type FolderCommand,
  FolderReleaseGrant,
  FolderSha256,
  FOLDER_LIMITS as L,
  Ok,
  sameFolderGeneration,
} from "@ocw/contracts";
import {
  type FolderAuthorityReply,
  type FolderAuthorityRequest,
  type FolderDesktopIdentity,
  type FolderExportPreview,
  FolderExportStart,
  FolderExportStarted,
  FolderPreflight,
  FolderExportPreview as Preview,
} from "@ocw/contracts/folder-native";
import { z } from "zod";
import { captureFolderBaseline, sealBaseline } from "./capture.js";
import type { FolderConnection } from "./commands.js";
import { forgetOriginImages } from "./forget.js";
import { reserveSpace } from "./journal.js";
import { FolderLocks } from "./locks.js";
import { FolderFault, sha256 } from "./native.js";
import { type FolderRelay, transferImage } from "./relay.js";
import type { FolderRoots } from "./roots.js";
import { loadState, ordered, saveState } from "./state.js";

const Permit = z.strictObject({
  intent: FolderExportStart,
  sourceDigest: FolderSha256,
  rootDigest: FolderSha256,
  confirmedAt: z.int().positive(),
});
type Request = Extract<FolderAuthorityRequest, { step: `export-${string}` }>;
type Prepared = {
  identity: FolderDesktopIdentity;
  preview: FolderExportPreview;
  target: FolderPreflight;
  sourceDigest: string;
  rootDigest: string;
};
const hash = (body: unknown) => sha256(canonicalJson(body));
const permitName = (id: string) => "export-" + z.uuid().parse(id) + ".json";
const scratch = (roots: FolderRoots) => join(roots.directory, "scratch");
const alive = (check: () => boolean) => {
  if (!check()) throw new FolderFault("stale");
};

/** A preview leaves no path, contents, manifest or executable ticket on the
 * renderer. The advisory lock exists only during each complete comparison. */
export class FolderExports {
  private previews = new Map<string, Prepared>();
  private tickets = new Map<string, Prepared>();
  private locks: FolderLocks;
  constructor(
    private roots: FolderRoots,
    private cloud: FolderConnection,
  ) {
    this.locks = new FolderLocks(roots);
  }
  private async compare(choice: FolderPreflight["selection"], check: () => boolean) {
    const { record, volume } = await this.roots.pinFolderRoot(choice.folderId);
    if (
      record.revoked ||
      record.pendingSync ||
      record.revision !== choice.revision ||
      this.roots.pairing.deviceId !== choice.originDeviceId
    )
      throw new FolderFault("stale");
    const target = FolderPreflight.parse(await this.cloud.request("snapshots/preflight", choice));
    if (hash(target.selection) !== hash(choice)) throw new FolderFault("stale");
    const lock = await volume.lock();
    try {
      await this.locks.assertAvailable(choice.folderId);
      const baseline = await captureFolderBaseline(volume, choice.source, {
        lock,
        scratch: scratch(this.roots),
        check,
      });
      await reserveSpace(
        this.locks.vault,
        baseline.image.length + Buffer.byteLength(canonicalJson(baseline.pins)) + 16384,
      );
      const fresh = await this.roots.pinFolderRoot(choice.folderId);
      if (hash(fresh.record) !== hash(record)) throw new FolderFault("stale");
      lock.assertHeld();
      alive(check);
      return { target, baseline, record };
    } finally {
      await lock.release();
    }
  }
  async handle(req: Request, check: () => boolean): Promise<FolderAuthorityReply> {
    const { identity } = req;
    const now = Date.now();
    for (const map of [this.previews, this.tickets])
      for (const [id, item] of map) if (item.preview.expiresAt <= now) map.delete(id);
    alive(check);
    if (req.step === "export-preview") {
      const { selection } = req;
      if (this.previews.size + this.tickets.size >= 8) throw new FolderFault("busy");
      const { record, target, baseline: b } = await this.compare(selection, check);
      const rootDigest = hash(record),
        expiresAt = Date.now() + L.confirmationMs;
      const { serviceName, serviceOwnerName, serviceOwnerId, administrators } = target;
      const digest = hash({
        target,
        expiresAt,
        identity,
        rootDigest,
        manifest: b.baseline,
        sha256: b.sha256,
        sourceDigest: b.sourceDigest,
        exclusions: b.exclusions,
      });
      const preview = Preview.parse({
        kind: "preview",
        digest,
        selection,
        alias: record.alias,
        serviceName,
        serviceOwnerName,
        serviceOwnerId,
        administrators,
        baseline: b.baseline,
        files: b.files.length,
        bytes: b.image.length,
        ...(b.manifest.commit ? { commit: b.manifest.commit } : {}),
        exclusions: b.exclusions,
        expiresAt,
      });
      this.previews.set(selection.startId, {
        identity,
        preview,
        target,
        sourceDigest: b.sourceDigest,
        rootDigest,
      });
      return preview;
    }
    if (req.step === "export-review") {
      const { startId, digest } = req.proof;
      const held = this.previews.get(startId);
      this.previews.delete(startId);
      if (!held || hash(held.identity) !== hash(identity) || held.preview.digest !== digest)
        throw new FolderFault("stale");
      const ticket = randomUUID();
      this.tickets.set(ticket, held);
      return { kind: "confirm-export", ticket, preview: held.preview };
    }
    const prepared = this.tickets.get(req.ticket);
    this.tickets.delete(req.ticket);
    if (req.step === "export-cancel") throw new FolderFault("cancelled");
    if (!prepared || hash(prepared.identity) !== hash(identity) || prepared.preview.digest !== req.digest)
      throw new FolderFault("stale");
    const { preview, sourceDigest, rootDigest } = prepared;
    const valid = () => check() && Date.now() < preview.expiresAt;
    const { target, baseline: b, record } = await this.compare(preview.selection, valid);
    if (
      rootDigest !== hash(record) ||
      hash(target) !== hash(prepared.target) ||
      sourceDigest !== b.sourceDigest ||
      b.baseline !== preview.baseline
    )
      throw new FolderFault("stale");
    const { serviceOwnerId, payerHash, audienceHash, targetHash } = target;
    const intent = FolderExportStart.parse({
      ...preview.selection,
      serviceOwnerId,
      payerHash,
      audienceHash,
      targetHash,
      consentHash: preview.digest,
      baseline: b.baseline,
      sha256: b.sha256,
      bytes: b.image.length,
      files: b.files.length,
    });
    const permit = Permit.parse({ intent, sourceDigest, rootDigest, confirmedAt: Date.now() });
    const filename = permitName(intent.startId);
    await ordered(join(this.locks.vault, filename), async () => {
      if (await loadState(this.locks.vault, filename, Permit)) throw new FolderFault("stale");
      alive(valid);
      await saveState(this.locks.vault, filename, permit);
    });
    alive(valid);
    const result = FolderExportStarted.parse(await this.cloud.request("snapshots/start", intent));
    if (!check() || result.startId !== intent.startId) throw new FolderFault("stale");
    return result;
  }
}

type Command = Extract<FolderCommand, { generation: unknown }>;
export async function applySourceCommand(
  roots: FolderRoots,
  link: FolderRelay,
  c: Command,
): Promise<boolean> {
  const { generation: g, operationId } = c;
  const pair = roots.pairing;
  if (
    !link.current() ||
    g.originDeviceId !== pair.deviceId ||
    g.ownerId !== pair.ownerId ||
    g.organizationId !== pair.organizationId
  )
    return false;
  const locks = new FolderLocks(roots);
  const base = "snapshots/" + operationId + "/";
  if (c.action === "forget") return forgetOriginImages(locks, link, c);
  if (c.action === "release") {
    const grant = FolderReleaseGrant.parse(await link.request(base + "release", { generation: g }));
    if (grant.releaseId !== operationId || !sameFolderGeneration(g, grant.generation))
      throw new FolderFault("stale");
    alive(link.current);
    await locks.release(g, grant, link.current);
    Ok.parse(await link.request(base + "released", { generation: g }));
    return true;
  }
  if (c.action !== "freeze" || g.phase !== "preparation") return false;
  const intent = FolderExportStart.parse(await link.request(base + "source", { generation: g }));
  if (
    intent.folderId !== g.folderId ||
    intent.serviceDeviceId !== g.serviceDeviceId ||
    intent.originDeviceId !== g.originDeviceId
  )
    return false;
  const proof = {
    generation: g,
    baseline: intent.baseline,
    sha256: intent.sha256,
    consentHash: intent.consentHash,
  };
  const permit = await loadState(locks.vault, permitName(intent.startId), Permit);
  if (!permit || hash(permit.intent) !== hash(intent) || permit.confirmedAt + L.abandonedMs <= Date.now())
    return false;
  try {
    await locks.freeze(g, intent.revision, intent.baseline, async (volume, lock) => {
      const { record } = await roots.pinFolderRoot(g.folderId);
      if (hash(record) !== permit.rootDigest) return false;
      const b = await captureFolderBaseline(volume, intent.source, {
        lock,
        scratch: scratch(roots),
        check: link.current,
      });
      if (
        b.sourceDigest !== permit.sourceDigest ||
        b.baseline !== intent.baseline ||
        b.sha256 !== intent.sha256 ||
        b.files.length !== intent.files ||
        b.image.length !== intent.bytes
      )
        return false;
      await sealBaseline(locks.vault, g.preparationId, b);
      return link.current();
    });
  } catch {
    if (link.current()) await link.request(base + "cancel", proof).catch(() => undefined);
    return false;
  }
  Ok.parse(await link.request(base + "frozen", proof));
  await transferImage(link, {
    dir: locks.vault,
    file: "baseline-" + g.preparationId + ".image",
    generation: g,
    operationId,
    purpose: "snapshot",
    direction: "upload",
    revision: intent.revision,
    manifestSha256: intent.baseline,
    sha256: intent.sha256,
    bytes: intent.bytes,
  });
  Ok.parse(await link.request(base + "dispatch", proof));
  return true;
}
