import { randomUUID } from "node:crypto";
import {
  canonicalFileName,
  canonicalJson,
  FolderApplyIntent,
  FolderApplyPermit,
  folderTreeAllowed,
  FOLDER_LIMITS as L,
} from "@ocw/contracts";
import {
  FolderAppliedSelection,
  FolderApplyConfirmation,
  type FolderComparisonProof,
  FolderSelection,
} from "@ocw/contracts/folder-native";
import { sanitizeString } from "../sanitize.js";
import { applyChange, checkSelectionEntry, type SelectionEntry } from "./apply-change.js";
import {
  type ApplicationBatch,
  acknowledgeBatch,
  pairingDigest,
  reportOf,
  serializedBatch,
  writeBatch,
} from "./apply-outbox.js";
import { entryProof, localFile, localProof, matchesData } from "./compare-local.js";
import { journalScope, reserveSpace } from "./journal.js";
import { FolderFault, type FolderVolume, sha256 } from "./native.js";
import type { FolderReview, Reviewed } from "./review.js";
import type { FolderLock } from "./writer.js";

type Ticket = { ticket: string; digest: string };
interface Prepared {
  confirmation: FolderApplyConfirmation;
  state: Reviewed;
  entries: SelectionEntry[];
}
function exact(verified: unknown): asserts verified {
  if (!verified) throw new FolderFault("stale");
}
function sameProof(a: FolderComparisonProof, b: FolderComparisonProof) {
  return a.previewId === b.previewId && a.digest === b.digest && matchesData(a.target, b.target);
}
function ticketMatches(ask: Ticket, response: Ticket) {
  return ask.ticket === response.ticket && ask.digest === response.digest;
}

async function selectedEntries(volume: FolderVolume, state: Reviewed, input: FolderSelection) {
  const { items } = state.preview;
  const selection: SelectionEntry[] = [];
  const occupied = new Set(
    items
      .flatMap((i) => [i.change.before, i.change.after])
      .flatMap((f) => (f ? [canonicalFileName(f.path)] : [])),
  );
  const targets: string[] = [];
  let last = -1;
  const positions = new Map(items.map((item, i) => [item.itemId, i]));
  for (const choice of input.choices) {
    const position = positions.get(choice.itemId);
    const entry = state.entries.get(choice.itemId);
    if (!entry || !state.viewed.has(choice.itemId) || position === undefined || position <= last)
      throw new FolderFault("denied");
    last = position;
    const { change, status } = entry.item;
    if (status !== "ready" && status !== "conflict") throw new FolderFault("denied");
    let copy = null;
    if (choice.decision === "apply") {
      if (status !== "ready" || choice.remove !== (change.kind === "removed" || change.kind === "renamed"))
        throw new FolderFault("denied");
      if (change.after) targets.push(change.after.path);
    }
    if (choice.decision === "copy") {
      if (
        !change.after ||
        entry.returned === null ||
        occupied.has(canonicalFileName(choice.path)) ||
        sanitizeString(choice.path, []) !== choice.path
      )
        throw new FolderFault("denied");
      targets.push(choice.path);
      copy = await localFile(volume, choice.path);
      if (copy.file) throw new FolderFault("conflict");
    }
    const pick = { choice, entry, copy };
    await checkSelectionEntry(volume, pick, new Map());
    selection.push(pick);
  }
  if (!folderTreeAllowed(targets)) throw new FolderFault("conflict");
  return selection;
}
function evidence(
  state: Reviewed,
  selection: FolderSelection,
  entries: SelectionEntry[],
  selectionId: string,
) {
  return sha256(
    canonicalJson({
      selection,
      selectionId,
      identity: state.identity,
      nonce: state.nonce,
      grant: state.grant,
      proof: entries.map(({ entry, copy }) => ({ entry: entryProof(entry), copy: localProof(copy) })),
    }),
  );
}

export class FolderApply {
  private pending?: Prepared;
  private active?: { proof: FolderComparisonProof; stop: boolean };
  private serial = 0;
  private timer?: NodeJS.Timeout;
  constructor(private readonly review: FolderReview) {}
  private clear() {
    this.pending = undefined;
    clearTimeout(this.timer);
    this.serial++;
  }
  cancel(response: Ticket) {
    if (this.pending && ticketMatches(this.pending.confirmation, response)) this.clear();
  }
  interrupt(proof: FolderComparisonProof) {
    if (!this.active || !sameProof(proof, this.active.proof)) return false;
    this.active.stop = true;
    return true;
  }
  private async guarded<T>(state: Reviewed, work: (volume: FolderVolume, lock: FolderLock) => Promise<T>) {
    const { grant } = state;
    return this.review.locks.apply(grant.generation, async (record, volume, lock, held, head) => {
      exact(
        head === state.highWater &&
          held.baseline === grant.baseline &&
          held.revision === grant.revision &&
          record.revision === (grant.reviewRevision ?? grant.revision) &&
          record.nonce === state.nonce &&
          volume.identity === state.identity,
      );
      lock.assertHeld();
      return work(volume, lock);
    });
  }
  async prepare(input: FolderSelection) {
    if (this.active) throw new FolderFault("busy");
    this.clear();
    const serial = this.serial,
      selection = FolderSelection.parse(input);
    const state = this.review.selected(selection),
      { grant, preview } = state;
    await this.review.authority(selection.target, grant);
    const entries = await this.guarded(state, (volume) => selectedEntries(volume, state, selection));
    await this.review.authority(selection.target, grant);
    exact(serial === this.serial && this.review.selected(selection) === state);
    const selectionId = randomUUID();
    const confirmation = FolderApplyConfirmation.parse({
      kind: "confirm-apply",
      ticket: randomUUID(),
      digest: evidence(state, selection, entries, selectionId),
      selection,
      selectionId,
      alias: preview.alias,
      baseline: grant.baseline,
      validUntil: preview.validUntil,
      items: entries.map((e) => e.entry.item),
    });
    if (Buffer.byteLength(JSON.stringify(confirmation)) > L.scan - 8192) throw new FolderFault("limit");
    this.pending = { confirmation, state, entries };
    this.timer = setTimeout(() => this.clear(), Math.max(0, confirmation.validUntil - Date.now()));
    this.timer.unref();
    return confirmation;
  }
  async applyFolderSelection(response: Ticket): Promise<FolderAppliedSelection> {
    const prepared = this.pending;
    if (!prepared || !ticketMatches(prepared.confirmation, response) || this.active)
      throw new FolderFault("denied");
    this.clear();
    const { state, entries, confirmation } = prepared;
    const { selection, digest, selectionId, validUntil } = confirmation;
    const { grant } = state;
    const active = { proof: selection, stop: false };
    this.active = active;
    const current = () => {
      try {
        return this.active === active && this.review.selected(selection) === state && Date.now() < validUntil;
      } catch {
        return false;
      }
    };
    try {
      exact(current());
      await this.review.authority(selection.target, grant);
      return await this.guarded(state, async (volume, lock) => {
        exact(current() && evidence(state, selection, entries, selectionId) === digest);
        // Window-wide preflight precedes even the first staged file.
        for (const entry of entries) await checkSelectionEntry(volume, entry, new Map());
        const { vault } = this.review.locks;
        await reserveSpace(
          vault,
          entries.reduce((n, e) => n + 16384 + (e.entry.item.change.after?.bytes ?? 0), 0),
        );
        await volume.check();
        lock.assertHeld();
        exact(current());
        if (active.stop) throw new FolderFault("cancelled");
        const intent = FolderApplyIntent.parse({
          ...selection.target,
          ...(grant.reviewRevision ? { reviewRevision: grant.reviewRevision } : {}),
          selectionId,
          digest,
          itemIds: selection.choices.map((c) => c.itemId),
        });
        const authorize = async () => {
          if (!current()) throw new FolderFault("offline");
          const fresh = FolderApplyPermit.parse(
            await this.review.link.request("results/" + intent.resultId + "/apply", intent),
          );
          const { expiresAt, ...binding } = fresh;
          exact(
            matchesData(intent, binding) &&
              Date.parse(expiresAt) > Date.now() &&
              Date.parse(expiresAt) <= Date.parse(grant.expiresAt) &&
              current(),
          );
          return fresh;
        };
        const permit = await authorize();
        const check = () => current() && Date.now() < Date.parse(permit.expiresAt);
        const batch: ApplicationBatch = {
          permit,
          identity: state.identity,
          generation: grant.generation,
          pairing: pairingDigest(this.review.roots),
          notified: false,
          actions: entries.map(({ choice, entry }) => ({
            itemId: choice.itemId,
            outcome: "pending" as const,
            writes:
              choice.decision === "keep"
                ? []
                : choice.decision === "apply" && entry.item.change.kind === "renamed"
                  ? [randomUUID(), randomUUID()]
                  : [randomUUID()],
          })),
        };
        return serializedBatch(vault, batch, async () => {
          await writeBatch(vault, batch);
          const ctx = {
            volume,
            vault,
            lock,
            check,
            created: new Map<string, string>(),
            scope: journalScope(this.review.roots.pairing, grant.generation.folderId),
            permit: async () => matchesData(permit, await authorize()) && check(),
          };
          for (const [index, entry] of entries.entries()) {
            if (active.stop || !check()) break;
            lock.assertHeld();
            const action = batch.actions[index]!;
            action.outcome = "working";
            await writeBatch(vault, batch);
            try {
              if (entry.choice.decision === "keep" && !(await ctx.permit())) throw new FolderFault("denied");
              action.outcome = await applyChange(ctx, entry, action.writes);
            } catch (error) {
              // Unknown failures may follow a publication. Preserve the
              // working marker for the independent journal reconciler.
              if (!(error instanceof FolderFault) || error.code === "io") throw error;
              action.outcome = ["stale", "conflict", "missing", "unsupported"].includes(error.code)
                ? "conflict"
                : "failed";
            }
            await writeBatch(vault, batch);
            if (action.outcome === "failed" || action.outcome === "conflict") break;
          }
          const report = reportOf(batch);
          const pendingSync = await acknowledgeBatch(vault, this.review.link, batch).then(
            () => false,
            () => true,
          );
          return FolderAppliedSelection.parse({
            kind: "applied-selection",
            receipt: report.receipt,
            pendingSync,
          });
        });
      });
    } finally {
      this.active = undefined;
      this.review.invalidate();
    }
  }
}
