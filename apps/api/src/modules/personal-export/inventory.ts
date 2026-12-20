import {
  PERSONAL_EXPORT_LIMITS as limits,
  type PersonalExportCategory,
  PersonalExportChoices,
  type PersonalExportExclusion,
  PersonalExportExclusions,
  type PersonalExportRequest,
} from "@ocw/contracts";
import { personalExportItems, type personalExports, type TenantCtx, type Tx } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import { exportDigest, type OwnedSource } from "../../lib/export-origin";
import { changed, type ExportContext, requireLiveOwner, tooLarge } from "./context";
import { type DocumentCheck, inspectSource } from "./documents";
import {
  boundSize,
  candidates,
  categoryOf,
  exactSource,
  type FrozenSource,
  readSource,
  sizeLimit,
  sourceProof,
} from "./sources";

export type ExportRow = typeof personalExports.$inferSelect;
type Pending = {
  proof: FrozenSource;
  label: string;
  entries: number;
  document?: OwnedSource;
  checked?: DocumentCheck;
};
type Exclusions = Map<PersonalExportExclusion, number>;
function count(exclusions: Exclusions, reason: PersonalExportExclusion) {
  exclusions.set(reason, (exclusions.get(reason) ?? 0) + 1);
}
function exclusionList(exclusions: Exclusions) {
  return [...exclusions].sort(([a], [b]) => a.localeCompare(b)).map(([reason, count]) => ({ reason, count }));
}

async function inspectCandidate(
  ctx: ExportContext,
  source: OwnedSource,
  signal: AbortSignal,
): Promise<Pending> {
  const summary = { proof: sourceProof(source), label: source.label, entries: source.entries.length };
  // Only small metadata about private objects may outlive the snapshot. No
  // storage calls are made inside it. Inline sources are inspected one by one.
  if (source.entries.some((e) => e.location.kind === "object")) {
    if (source.entries.some((e) => e.location.kind !== "object")) throw changed();
    return { ...summary, document: source };
  }
  return { ...summary, checked: await inspectSource(ctx.storage, source, signal) };
}
async function resolveCandidate(ctx: ExportContext, entry: Pending, signal: AbortSignal) {
  if (entry.checked) return entry.checked;
  if (!entry.document) throw changed();
  return inspectSource(ctx.storage, entry.document, signal);
}

export function inventoryCommitment(
  cutoff: Date,
  categories: readonly string[],
  excluded: unknown,
  items: readonly FrozenSource[],
) {
  return exportDigest([
    1,
    cutoff.toISOString(),
    categories,
    PersonalExportExclusions.parse(excluded),
    items.map(sourceProof),
  ]);
}
export async function freezeInventory(
  ctx: ExportContext,
  owner: TenantCtx,
  input: PersonalExportRequest,
  signal: AbortSignal,
) {
  const categories = [...input.categories].sort();
  const { cutoff, pending, omitted } = await ctx.core.db.withTenant(
    owner,
    async (tx) => {
      await requireLiveOwner(ctx, tx);
      const [clock] = (await tx.execute(sql`select transaction_timestamp() as cutoff`)).rows;
      const cutoff = clock?.cutoff instanceof Date ? clock.cutoff : new Date(String(clock?.cutoff));
      const pending: Pending[] = [];
      const omitted: Exclusions = new Map();
      for await (const key of candidates(tx, input)) {
        signal.throwIfAborted();
        const item = await readSource(ctx, tx, key);
        if (!item) {
          if (input.selected) throw changed();
          count(omitted, "unverified");
          continue;
        }
        if (item.entries.some((file) => file.bytes > sizeLimit(ctx, item.sourceKind))) throw tooLarge();
        const entry = await inspectCandidate(ctx, item, signal);
        if (entry.checked && !entry.checked.eligible) {
          if (input.selected) throw changed();
          count(omitted, entry.checked.reason);
          continue;
        }
        if (pending.length >= limits.items) throw tooLarge();
        pending.push(entry);
      }
      return { cutoff, pending, omitted };
    },
    { isolationLevel: "repeatable read" },
  );
  const items: FrozenSource[] = [];
  let bytes = 0,
    entries = 0;
  for (const row of pending) {
    const result = await resolveCandidate(ctx, row, signal);
    if (!result.eligible) {
      if (input.selected) throw changed();
      count(omitted, result.reason);
      continue;
    }
    items.push(row.proof);
    entries += row.entries;
    bytes += result.bytes;
    boundSize(entries, bytes);
  }
  const excluded = exclusionList(omitted);
  const selectionDigest = inventoryCommitment(cutoff, categories, excluded, items);
  return { categories, cutoff, excluded, items, selectionDigest };
}

export async function loadInventory(tx: Tx, job: ExportRow) {
  const items = await tx
    .select()
    .from(personalExportItems)
    .where(
      and(eq(personalExportItems.exportId, job.id), eq(personalExportItems.generationId, job.generationId)),
    )
    .orderBy(personalExportItems.ordinal)
    .limit(limits.items + 1);
  if (
    items.length !== job.included ||
    items.some((item, i) => item.ordinal !== i + 1) ||
    inventoryCommitment(new Date(job.cutoff), job.categories, job.excluded, items) !== job.selectionDigest
  )
    throw changed();
  return items.map(sourceProof);
}
export async function recheckInventory(ctx: ExportContext, tx: Tx, items: readonly FrozenSource[]) {
  for (const proof of items) await exactSource(ctx, tx, proof);
}

/** A bounded page includes only live, inspected sources. Continue through
 * exclusions to avoid leaking their IDs or names via an opaque cursor. */
export async function exportChoices(
  ctx: ExportContext,
  owner: TenantCtx,
  category: PersonalExportCategory,
  cursor: string | undefined,
  signal: AbortSignal,
) {
  const items: PersonalExportChoices["items"] = [];
  const proofs: FrozenSource[] = [];
  const limit = 25;
  let after = cursor;
  let full = false;
  while (!full) {
    const batch = await ctx.core.db.withTenant(
      owner,
      async (tx) => {
        await requireLiveOwner(ctx, tx);
        const selected: Pending[] = [];
        let raw = 0,
          last = after;
        for await (const key of candidates(tx, { categories: [category] }, after)) {
          signal.throwIfAborted();
          last = key.sourceId;
          const source = await readSource(ctx, tx, key);
          if (source && source.entries.reduce((n, e) => n + e.bytes, 0) <= sizeLimit(ctx, key.sourceKind))
            selected.push(await inspectCandidate(ctx, source, signal));
          if (++raw === 32) break;
        }
        return { selected, last, more: raw === 32 };
      },
      { isolationLevel: "repeatable read" },
    );
    for (const row of batch.selected) {
      const result = await resolveCandidate(ctx, row, signal);
      if (!result.eligible) continue;
      if (items.length === limit) {
        full = true;
        break;
      }
      proofs.push(row.proof);
      items.push({
        category: categoryOf[row.proof.sourceKind],
        id: row.proof.sourceId,
        label: row.label,
        bytes: result.bytes,
      });
    }
    if (!batch.more) break;
    after = batch.last;
  }
  // Inspect storage without holding any source lock, then compare the entire
  // page together. A replacement during the last read invalidates the first
  // label and the continuation cursor just like a replacement of the last.
  return ctx.core.db.withTenant(owner, async (tx) => {
    signal.throwIfAborted();
    await requireLiveOwner(ctx, tx);
    await recheckInventory(ctx, tx, proofs);
    signal.throwIfAborted();
    return PersonalExportChoices.parse({ items, nextCursor: full ? items.at(-1)?.id : null });
  });
}
