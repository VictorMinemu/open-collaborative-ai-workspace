import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { canonicalJson, FolderResultGrant, FOLDER_LIMITS as L } from "@ocw/contracts";
import {
  FolderComparison,
  FolderComparisonFile,
  type FolderComparisonProof,
  FolderComparisonRequest,
  FolderComparisonTarget,
} from "@ocw/contracts/folder-native";
import { flushFolderApplications } from "./apply-outbox.js";
import { openBaseline, readPrivateImage } from "./capture.js";
import {
  type ComparedEntry,
  compareEntry,
  entryProof,
  localFile,
  localProof,
  matchesData,
  verifyComparison,
  withheld,
} from "./compare-local.js";
import { FolderLocks } from "./locks.js";
import { FolderFault, type FolderVolume, sha256 } from "./native.js";
import { type FolderRelay, transferImage } from "./relay.js";
import { decodeFolderResult, resultFilename } from "./result.js";
import type { FolderRoots } from "./roots.js";
import { ordered } from "./state.js";

export interface Reviewed {
  grant: FolderResultGrant;
  preview: FolderComparison;
  entries: Map<string, ComparedEntry>;
  nonce: string;
  highWater: string;
  identity: string;
  viewed: Set<string>;
}
function requireCurrent(value: unknown): asserts value {
  if (!value) throw new FolderFault("stale");
}
export async function recheckFile(volume: FolderVolume, entry: ComparedEntry) {
  if (!entry.saved || entry.item.status === "withheld") throw new FolderFault("denied");
  for (const pinned of [entry.saved, entry.destination]) {
    if (!pinned) continue;
    const saved = await localFile(volume, pinned.path);
    requireCurrent(matchesData(localProof(saved), localProof(pinned)));
  }
}

/** One comparison per authenticated pairing. No preview survives a reconnect.
 * A replacement request consumes the previous handle even on failure. */
export class FolderReview {
  readonly locks: FolderLocks;
  private active?: Reviewed;
  private timer?: NodeJS.Timeout;
  private sequence = 0;
  constructor(
    readonly roots: FolderRoots,
    readonly link: FolderRelay,
    private readonly trusted: () => boolean = () => true,
  ) {
    this.locks = new FolderLocks(roots);
  }
  invalidate() {
    this.sequence++;
    this.active = undefined;
    clearTimeout(this.timer);
  }
  current() {
    if (!this.link.current() || !this.trusted()) throw new FolderFault("offline");
  }
  async authority(target: FolderComparisonTarget, expected?: FolderResultGrant) {
    this.current();
    const { resultId, ...ref } = target;
    const { organizationId, ownerId, deviceId } = this.roots.pairing;
    if (ref.originDeviceId !== deviceId) throw new FolderFault("denied");
    const response = FolderResultGrant.safeParse(
      await this.link.request("results/" + resultId + "/grant", ref),
    );
    this.current();
    if (!response.success) throw new FolderFault("denied");
    const grant = response.data,
      g = grant.generation;
    requireCurrent(
      resultId === grant.resultId &&
        g.generation === ref.generation &&
        g.preparationId === ref.preparationId &&
        g.ownerId === ownerId &&
        g.organizationId === organizationId &&
        g.originDeviceId === deviceId &&
        (!expected || matchesData(grant, expected)),
    );
    if (Date.parse(grant.expiresAt) <= Date.now()) throw new FolderFault("expired");
    return grant;
  }
  async reviewFolderResult(input: FolderComparisonTarget): Promise<FolderComparison> {
    this.invalidate();
    const sequence = this.sequence;
    const target = FolderComparisonTarget.parse(input);
    this.current();
    if (target.originDeviceId !== this.roots.pairing.deviceId) throw new FolderFault("denied");
    await flushFolderApplications(this.roots, this.link, target.resultId);
    const grant = await this.authority(target);
    const { generation: g, content, releaseId, revision, reviewRevision } = grant;
    const dir = this.locks.vault,
      file = resultFilename(g);
    const check = () => {
      this.current();
      requireCurrent(sequence === this.sequence);
      if (Date.parse(grant.expiresAt) <= Date.now()) throw new FolderFault("expired");
    };
    return ordered(join(dir, "return-" + g.preparationId), async () => {
      check();
      const baseline = await openBaseline(dir, g.preparationId);
      requireCurrent(baseline.baseline === grant.baseline);
      const highWater = await this.locks.apply(g, async (record, volume, lock, held, head) => {
        check();
        requireCurrent(
          record.revision === (reviewRevision ?? revision) &&
            held.baseline === grant.baseline &&
            held.revision === revision &&
            baseline.identity === volume.identity,
        );
        lock.assertHeld();
        return head;
      });
      await transferImage(this.link, {
        dir,
        file,
        generation: g,
        operationId: releaseId,
        direction: "download",
        purpose: "result",
        revision,
        ...(reviewRevision ? { reviewRevision } : {}),
        ...content,
      });
      check();
      const reply = await decodeFolderResult(await readPrivateImage(dir, file), grant.baseline);
      const index = verifyComparison(grant, baseline, reply, baseline.identity);
      const deadline = Date.now() + L.scanMs;
      const records = await this.locks.apply(g, async (record, volume, lock, held, head) => {
        requireCurrent(
          highWater === head &&
            record.revision === (reviewRevision ?? revision) &&
            held.baseline === grant.baseline &&
            held.revision === revision &&
            baseline.identity === volume.identity,
        );
        const entries = new Map<string, ComparedEntry>();
        let remaining: number = L.archive;
        for (let i = 0; i < index.changes.length; i++) {
          check();
          if (Date.now() >= deadline) throw new FolderFault("limit");
          lock.assertHeld();
          const entry = await compareEntry(volume, index, i, grant),
            item = entry.item;
          const size = (item.saved?.bytes ?? 0) + (item.destination?.bytes ?? 0);
          if (size <= remaining) {
            remaining -= size;
            entries.set(item.itemId, entry);
          } else entries.set(item.itemId, withheld(item.itemId, item.change));
        }
        await volume.check();
        lock.assertHeld();
        return { alias: record.alias, nonce: record.nonce, identity: volume.identity, entries };
      });
      await this.authority(target, grant);
      check();
      const { entries, identity, nonce, alias } = records;
      const previewId = randomUUID(),
        validUntil = Math.min(Date.now() + L.confirmationMs, Date.parse(grant.expiresAt));
      const digest = sha256(
        canonicalJson({
          target,
          highWater,
          grant,
          identity,
          nonce,
          alias,
          previewId,
          validUntil,
          entries: [...entries.values()].map(entryProof),
        }),
      );
      const preview = FolderComparison.parse({
        kind: "comparison",
        target,
        previewId,
        digest,
        alias,
        folderId: g.folderId,
        baseline: grant.baseline,
        createdAt: grant.createdAt,
        expiresAt: grant.expiresAt,
        validUntil,
        items: [...entries.values()].map((e) => e.item),
      });
      if (Buffer.byteLength(JSON.stringify(preview)) > L.scan - 8192) throw new FolderFault("limit");
      check();
      this.active = { grant, entries, nonce, highWater, identity, preview, viewed: new Set() };
      this.timer = setTimeout(() => this.invalidate(), Math.max(0, validUntil - Date.now()));
      this.timer.unref();
      return preview;
    });
  }
  selected(request: FolderComparisonProof) {
    this.current();
    const state = this.active;
    requireCurrent(
      state &&
        state.preview.previewId === request.previewId &&
        state.preview.digest === request.digest &&
        matchesData(state.preview.target, request.target),
    );
    if (state.preview.validUntil <= Date.now()) throw new FolderFault("expired");
    return state;
  }
  async detail(input: FolderComparisonRequest): Promise<FolderComparisonFile> {
    const request = FolderComparisonRequest.parse(input);
    const state = this.selected(request),
      entry = state.entries.get(request.itemId);
    if (!entry || entry.item.status === "withheld") throw new FolderFault("denied");
    const { grant, preview } = state;
    await this.authority(request.target, grant);
    await this.locks.apply(grant.generation, async (record, volume, lock, held, head) => {
      requireCurrent(
        head === state.highWater &&
          held.revision === grant.revision &&
          record.revision === (grant.reviewRevision ?? grant.revision) &&
          record.nonce === state.nonce &&
          volume.identity === state.identity &&
          held.baseline === grant.baseline,
      );
      await recheckFile(volume, entry);
      await volume.check();
      lock.assertHeld();
    });
    await this.authority(request.target, grant);
    requireCurrent(this.selected(request) === state);
    const file = FolderComparisonFile.parse({
      kind: "comparison-file",
      ...request,
      validUntil: preview.validUntil,
      base: entry.base,
      saved: entry.saved?.text ?? null,
      returned: entry.returned,
      destination: entry.destination?.text ?? null,
    });
    state.viewed.add(request.itemId);
    return file;
  }
}
