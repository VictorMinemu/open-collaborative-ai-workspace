import { randomUUID } from "node:crypto";
import { mkdir, statfs } from "node:fs/promises";
import { join } from "node:path";
import {
  canonicalJson,
  type FolderGeneration,
  FolderPreparation,
  FolderStaged,
  FolderStageGrant,
  Id,
  FOLDER_LIMITS as L,
  Ok,
  sameFolderGeneration,
} from "@ocw/contracts";
import { z } from "zod";
import { captureFolderBaseline, readPrivateImage } from "./capture.js";
import { type FenceKey, FolderFence } from "./fence.js";
import type { QualifiedHost } from "./isolation.js";
import { reserveSpace } from "./journal.js";
import { decodeFolderImage, type FolderImage } from "./manifest.js";
import { FolderFault, type FolderHelper, type FolderVolume, probeFolderVolume, sha256 } from "./native.js";
import { type FolderRelay, transferImage } from "./relay.js";
import { loadState, ordered, privateDirectory, saveState } from "./state.js";

const Installed = z.strictObject({
  grant: FolderStageGrant,
  nonce: Id,
  status: z.enum(["reserved", "installing", "staged", "quarantined"]),
  identity: z.string().min(1).nullable(),
  vaultIdentity: z.string().min(1).nullable(),
});
export type StageRecord = z.infer<typeof Installed>;
export function preparationOf(g: FolderGeneration): FolderPreparation {
  const { organizationId, ownerId, folderId, generation, originDeviceId, serviceDeviceId, preparationId } = g;
  return FolderPreparation.parse({
    organizationId,
    ownerId,
    folderId,
    generation,
    originDeviceId,
    serviceDeviceId,
    preparationId,
    phase: "preparation",
  });
}
export const fenceKey = (g: FolderGeneration): FenceKey => ({
  folderId: g.folderId,
  generation: g.generation,
  preparationId: g.preparationId,
});
const receipt = ({ generation, stageId, baseline, sha256 }: FolderStageGrant) =>
  FolderStaged.parse({ kind: "staged", generation, stageId, baseline, sha256 });
function sameGrant(a: FolderStageGrant, b: FolderStageGrant) {
  return canonicalJson(a) === canonicalJson(b);
}
function requireMatch(condition: unknown): asserts condition {
  if (!condition) throw new FolderFault("stale");
}

/** The only publishing step is an fsynced private record. Until then, neither
 * this registry nor the ordinary project catalog can resolve the tree. */
export class FolderStages {
  readonly directory: string;
  readonly incoming: string;
  readonly journal: string;
  readonly fence: FolderFence;
  constructor(
    home: string,
    readonly helper: FolderHelper,
    private device: Pick<FolderGeneration, "organizationId" | "serviceDeviceId">,
  ) {
    this.directory = join(home, "folder-service");
    this.incoming = join(this.directory, "images");
    this.journal = join(this.directory, "journal");
    this.fence = new FolderFence(this.journal);
  }
  async initialize() {
    await privateDirectory(this.directory);
    await privateDirectory(this.incoming);
    await privateDirectory(this.journal);
    await privateDirectory(join(this.directory, "copies"));
  }
  private guard(g: FolderGeneration) {
    const p = preparationOf(g);
    requireMatch(
      p.organizationId === this.device.organizationId && p.serviceDeviceId === this.device.serviceDeviceId,
    );
    return p;
  }
  filename(g: FolderGeneration) {
    return "snapshot-" + this.guard(g).preparationId + ".image";
  }
  private name(g: FolderGeneration) {
    return "stage-" + this.guard(g).preparationId + ".json";
  }
  private base(state: StageRecord) {
    return join(this.directory, "copies", Id.parse(state.nonce));
  }
  async examine(g: FolderGeneration) {
    const record = await loadState(this.journal, this.name(g), Installed);
    if (record) requireMatch(sameFolderGeneration(record.grant.generation, this.guard(g)));
    return record;
  }
  private save(record: StageRecord) {
    return saveState(this.journal, this.name(record.grant.generation), Installed.parse(record));
  }
  async reopen(record: StageRecord) {
    const base = this.base(record);
    const root = await privateDirectory(join(base, "work"));
    const vault = await privateDirectory(join(base, "vault"));
    const volume = await probeFolderVolume(this.helper, root, vault);
    requireMatch(record.identity === volume.identity && record.vaultIdentity === volume.vaultIdentity);
    return { root, vault, volume };
  }
  serialize<T>(g: FolderGeneration, fn: () => Promise<T>) {
    return ordered(join(this.journal, this.name(g)), fn);
  }
  private readonly pending = new Map<string, { grant: string; op: Promise<boolean> }>();
  /** An incoming archive stream also counts as installation in progress.
   * A duplicate delivery joins it. Close waits until it can no longer write. */
  async trackStage(g: FolderGeneration, operationId: string, work: () => Promise<boolean>) {
    const key = this.name(g);
    const current = this.pending.get(key);
    const grant = canonicalJson({ g, operationId });
    if (current) {
      requireMatch(grant === current.grant);
      return current.op;
    }
    const op = work();
    this.pending.set(key, { grant, op });
    try {
      return await op;
    } finally {
      this.pending.delete(key);
    }
  }
  async drainStage(g: FolderGeneration) {
    await this.pending.get(this.name(g))?.op.catch(() => {});
  }
  async fenceFirst(g: FolderGeneration) {
    this.guard(g);
    await this.initialize();
    return this.fence.beginClose(fenceKey(g), true, g.phase === "execution" ? g.sessionId : null);
  }
  async verifiedTree(g: FolderGeneration) {
    const record = await this.examine(g);
    requireMatch(record?.status === "staged");
    const { root } = await this.reopen(record);
    await this.fence.assertActive(fenceKey(g));
    return root;
  }
  async localProject(g: FolderGeneration) {
    await this.verifiedTree(g);
    return "folder:" + g.preparationId;
  }
  private async reserveLocked(input: FolderStageGrant) {
    const grant = FolderStageGrant.parse(input),
      g = this.guard(grant.generation);
    const deadline = Date.parse(grant.deadline);
    if (deadline <= Date.now() || deadline > Date.now() + L.claimMs) throw new FolderFault("expired");
    await this.initialize();
    const record = await this.examine(g);
    if (record) requireMatch(sameGrant(record.grant, grant));
    await this.fence.admit(fenceKey(g), deadline);
    if (record) {
      if (record.status === "installing") {
        await this.save({ ...record, status: "quarantined" });
        throw new FolderFault("conflict");
      }
      requireMatch(record.status !== "quarantined");
      return record;
    }
    const state = Installed.parse({
      grant,
      nonce: randomUUID(),
      status: "reserved",
      identity: null,
      vaultIdentity: null,
    });
    await this.save(state);
    return state;
  }
  reserve(grant: FolderStageGrant) {
    return this.serialize(grant.generation, () => this.reserveLocked(grant));
  }
  async baseline(grant: FolderStageGrant) {
    const raw = await readPrivateImage(this.incoming, this.filename(grant.generation));
    requireMatch(raw.length === grant.bytes && sha256(raw) === grant.sha256);
    const image = await decodeFolderImage(raw);
    requireMatch(
      image.baseline === grant.baseline &&
        image.sha256 === grant.sha256 &&
        image.files.length === grant.files,
    );
    return image;
  }
  /** Verify again after publication moves. No program or repository command
   * ever runs in the imported bytes. Partial trees stay private for recovery. */
  private async populate(
    volume: FolderVolume,
    image: FolderImage,
    grant: FolderStageGrant,
    install: boolean,
    onEntry?: () => Promise<void>,
  ) {
    const key = fenceKey(grant.generation),
      lock = await volume.lock();
    try {
      if (install)
        for (const item of image.files) {
          await this.fence.assertActive(key);
          lock.assertHeld();
          const slot = randomUUID();
          const parents = await volume.parents(item.path);
          const staged = await volume.stage(slot, item.bytes, item.mode);
          requireMatch(staged.mode === item.mode && staged.bytes.equals(item.bytes));
          await this.fence.assertActive(key);
          await volume.publish(item.path, slot, staged.identity, parents.parent);
          const landed = await volume.read(item.path);
          requireMatch(
            landed.identity === staged.identity &&
              landed.mode === item.mode &&
              landed.bytes.equals(item.bytes),
          );
          await onEntry?.();
        }
      await this.fence.assertActive(key);
      const after = await captureFolderBaseline(
        volume,
        { kind: "archive" },
        { lock, result: true, deadline: Date.parse(grant.deadline) },
      );
      requireMatch(canonicalJson(after.manifest.files) === canonicalJson(image.manifest.files));
      lock.assertHeld();
    } finally {
      await lock.release();
    }
  }
  async materialize(input: FolderStageGrant, onEntry?: () => Promise<void>) {
    return this.serialize(input.generation, async () => {
      const record = await this.reserveLocked(input);
      const { grant } = record,
        g = grant.generation;
      const image = await this.baseline(grant);
      if (record.status === "staged") {
        const { volume } = await this.reopen(record);
        await this.populate(volume, image, grant, false);
        await this.fence.assertActive(fenceKey(g));
        return receipt(grant);
      }
      const space = image.files.reduce((n, f) => n + Math.max(f.bytes.length, 4096), 0) + L.file + 65536;
      await reserveSpace(this.incoming, space);
      const disk = await statfs(this.directory);
      if (disk.bavail * disk.bsize < space + L.file) throw new FolderFault("limit");
      record.status = "installing";
      await this.save(record);
      try {
        await this.fence.assertActive(fenceKey(g));
        const base = this.base(record);
        await mkdir(base, { mode: 0o700 });
        const root = await privateDirectory(join(base, "work"));
        const vault = await privateDirectory(join(base, "vault"));
        const volume = await probeFolderVolume(this.helper, root, vault);
        record.identity = volume.identity;
        record.vaultIdentity = volume.vaultIdentity;
        await this.save(record);
        await this.populate(volume, image, grant, true, onEntry);
        await this.fence.publish(fenceKey(g), () => this.save({ ...record, status: "staged" }));
        return receipt(grant);
      } catch (error) {
        await this.save({ ...record, status: "quarantined" });
        throw error;
      }
    });
  }
}

type StageCommand = { action: "stage"; generation: FolderPreparation; operationId: string };
/** Only this production boundary can claim a stream. A successful inert
 * materialization test is never accepted as system isolation evidence. */
export async function stageFolderGeneration(
  stages: FolderStages,
  link: FolderRelay,
  cmd: StageCommand,
  proof?: QualifiedHost,
) {
  if (!proof) throw new FolderFault("unsupported");
  const g = cmd.generation;
  return stages.trackStage(g, cmd.operationId, async () => {
    const base = "stages/" + Id.parse(cmd.operationId) + "/";
    const grant = FolderStageGrant.parse(await link.request(base + "grant", { generation: g }));
    requireMatch(
      grant.stageId === cmd.operationId && sameFolderGeneration(grant.generation, g) && link.current(),
    );
    await proof.verify(grant.runtime);
    const record = await stages.reserve(grant);
    if (record.status !== "staged") {
      await transferImage(link, {
        dir: stages.incoming,
        file: stages.filename(g),
        generation: g,
        operationId: cmd.operationId,
        purpose: "snapshot",
        direction: "download",
        sha256: grant.sha256,
        bytes: grant.bytes,
        manifestSha256: grant.baseline,
        revision: grant.revision,
      });
    }
    const receipt = await stages.materialize(grant);
    await stages.fence.assertActive(fenceKey(g));
    requireMatch(link.current());
    Ok.parse(await link.request(base + "staged", receipt));
    return true;
  });
}
