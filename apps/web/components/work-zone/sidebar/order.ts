import { SIDEBAR_ORDER_ITEMS_MAX } from "@ocw/contracts";

/**
 * The person's own order of the Work Zone sidebar (ADR-0177), as pure functions. A list (the sections, a department's
 * projects, a project's sessions, …) without a saved order keeps its automatic one.
 */

/** A list the sidebar draws now, where rows can be moved: a closed one, or search results, is never here. */
export interface SortableList {
  /** Its `SidebarOrderKey`. */
  key: string;
  /** The ids drawn, in order. */
  shown: readonly string[];
  /** Ids of the list behind its "+N more", in order. */
  rest: readonly string[];
  /** The person ordered it: "Reset order" has something to do. */
  manual: boolean;
}

/** The saved order over the automatic one: placed rows keep their place, the others go `first` or `last`. */
export function inOrder<T>(
  rows: readonly T[],
  saved: readonly string[] | undefined,
  idOf: (row: T) => string,
  others: "first" | "last",
): T[] {
  if (!saved?.length) return [...rows];
  const rank = new Map(saved.map((id, i) => [id, i]));
  const placed = rows
    .filter((r) => rank.has(idOf(r)))
    .sort((a, b) => (rank.get(idOf(a)) ?? 0) - (rank.get(idOf(b)) ?? 0));
  const loose = rows.filter((r) => !rank.has(idOf(r)));
  return others === "first" ? [...loose, ...placed] : [...placed, ...loose];
}

/** The drawn ids with `id` at the gap `slot` (0 = before the first, `shown.length` = after the last); null = no move. */
export function moveToSlot(shown: readonly string[], id: string, slot: number): string[] | null {
  const from = shown.indexOf(id);
  if (from < 0 || slot < 0 || slot > shown.length || slot === from || slot === from + 1) return null;
  const next = shown.filter((x) => x !== id);
  next.splice(slot > from ? slot - 1 : slot, 0, id);
  return next;
}

/** One place up or down; null at the end of the list. */
export function moveStep(shown: readonly string[], id: string, to: "up" | "down"): string[] | null {
  const from = shown.indexOf(id);
  return from < 0 ? null : moveToSlot(shown, id, to === "up" ? from - 1 : from + 2);
}

/**
 * What is saved after a move: the drawn rows as the person left them, then the ones behind "+N more", so exactly the
 * same rows stay drawn. What the saved order places and this list does not hold now (a settled session that may come
 * back, a project out of reach) follows the row it was after.
 */
export function orderToSave(
  shown: readonly string[],
  rest: readonly string[],
  saved: readonly string[] | undefined,
): string[] {
  const here = new Set([...shown, ...rest]);
  const after = new Map<string | null, string[]>();
  let anchor: string | null = null;
  for (const id of saved ?? []) {
    if (here.has(id)) anchor = id;
    else after.set(anchor, [...(after.get(anchor) ?? []), id]);
  }
  const all = [...(after.get(null) ?? []), ...[...here].flatMap((id) => [id, ...(after.get(id) ?? [])])];
  // Over the limit, what is not here now gives its place first.
  let over = all.length - SIDEBAR_ORDER_ITEMS_MAX;
  const kept = over > 0 ? all.filter((id) => here.has(id) || over-- <= 0) : all;
  return kept.slice(0, SIDEBAR_ORDER_ITEMS_MAX);
}

/** A row on screen: its top, and the bottom of everything that moves with it. */
export interface Block {
  top: number;
  bottom: number;
}

/** How far outside a list a drop still means its first or last place. */
const EDGE = 20;

/** The gap of the list under the pointer (`blocks` in order), or null away from the list. */
export function slotAt(blocks: readonly Block[], y: number): number | null {
  const first = blocks[0];
  const last = blocks.at(-1);
  if (!first || !last || y < first.top - EDGE || y > last.bottom + EDGE) return null;
  return blocks.filter((b) => y > (b.top + b.bottom) / 2).length;
}
