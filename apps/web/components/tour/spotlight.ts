/**
 * Phase 35-08 (D-08; UI-SPEC § 4.2, § 4.3): the guided tour's spotlight geometry, pure so it is tested without a
 * browser. Coordinates are relative to the layer's container: the viewport in the page, the nav drawer's tour slot on a
 * phone's drawer steps.
 */
export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Size {
  width: number;
  height: number;
}

/** The 4 px spacing grid every hole edge sits on. */
const GRID = 4;

/**
 * How far the spotlight's ring reaches outside the hole: the 2 px `--ring` plus its 2 px `--background` offset. The hole
 * is kept this far inside its container, so a container that clips (the drawer slot, the viewport) never cuts the ring.
 */
export const RING_REACH = 4;

/**
 * The hole for an anchor: its rect grown by `pad` (8 px) on each side, snapped outward to the 4 px grid and clamped
 * inside the container with room for the ring. Null when the anchor has no size or lies wholly outside: a step never
 * points at nothing.
 */
export function holeFor(rect: Rect, viewport: Size, pad = 8): Rect | null {
  if (rect.width <= 0 || rect.height <= 0) return null;
  const min = RING_REACH;
  const maxX = Math.floor((viewport.width - RING_REACH) / GRID) * GRID;
  const maxY = Math.floor((viewport.height - RING_REACH) / GRID) * GRID;
  const left = Math.max(min, Math.floor((rect.x - pad) / GRID) * GRID);
  const top = Math.max(min, Math.floor((rect.y - pad) / GRID) * GRID);
  const right = Math.min(maxX, Math.ceil((rect.x + rect.width + pad) / GRID) * GRID);
  const bottom = Math.min(maxY, Math.ceil((rect.y + rect.height + pad) / GRID) * GRID);
  if (right <= left || bottom <= top) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/**
 * Where the phone's coachmark card sits in its container: at the bottom, unless the hole's bottom edge would fall under
 * a card of `cardHeight`, then at the top (`top-0 rounded-b-3xl`).
 */
export function cardPlacement(hole: Rect | null, cardHeight: number, viewport: Size): "bottom" | "top" {
  if (!hole) return "bottom";
  return hole.y + hole.height > viewport.height - cardHeight ? "top" : "bottom";
}
