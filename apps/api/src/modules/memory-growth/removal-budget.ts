import { GROWTH_LIMITS } from "@ocw/contracts";

/** The unchanged prefix and suffix cannot overlap. Compare code points before charging the original bytes. */
export function changedOriginalBytes(before: string, after: string): number {
  const a = Array.from(before),
    b = Array.from(after);
  let start = 0,
    tail = 0;
  const max = Math.min(a.length, b.length);
  while (start < max && a[start] === b[start]) start++;
  while (start + tail < max && a[a.length - tail - 1] === b[b.length - tail - 1]) tail++;
  return Buffer.byteLength(a.slice(start, a.length - tail).join(""));
}

export type RemovalBudget = {
  files: ReadonlyMap<string, { baseline: number; removed: number }>;
  retired: number;
  changed: number;
  operations: number;
};
type Spend = { file: string; baseline: number; removed: number; added: number; retire: boolean };

/** Carry the original per-file denominator over the entire run, including changes awaiting approval.
 * A refused batch leaves its caller's previous accounting intact. */
export function spendRemoval(previous: RemovalBudget | undefined, cost: Spend): RemovalBudget | null {
  const files = new Map(previous?.files);
  const original = files.get(cost.file) ?? { baseline: cost.baseline, removed: 0 };
  const removed = original.removed + cost.removed;
  const retired = (previous?.retired ?? 0) + Number(cost.retire);
  const changed = (previous?.changed ?? 0) + cost.added + cost.removed;
  const operations = (previous?.operations ?? 0) + 1;
  if (
    removed > Math.floor(original.baseline / 10) ||
    retired > GROWTH_LIMITS.retirements ||
    changed > GROWTH_LIMITS.changedBytes ||
    operations > GROWTH_LIMITS.operations
  )
    return null;
  files.set(cost.file, { baseline: original.baseline, removed });
  return { files, retired, changed, operations };
}
