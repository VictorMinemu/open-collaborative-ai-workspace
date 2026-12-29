import { describe, expect, it } from "vitest";
import { cardPlacement, holeFor, RING_REACH } from "./spotlight";

/**
 * Phase 35-08 (D-08; UI-SPEC § 4.2, § 4.3): the spotlight's geometry. The hole is the anchor's rect plus 8 px on each
 * side, snapped outward to the 4 px grid and kept inside its container far enough for the 2 px ring and its 2 px offset
 * to stay visible (the plan-05 ring was cut at the drawer's left edge and at the top bar's top edge).
 */
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };

const onGrid = (n: number) => n % 4 === 0;

describe("holeFor", () => {
  it("grows the rect by 8 px and snaps every edge outward to the 4 px grid", () => {
    const hole = holeFor({ x: 100, y: 101, width: 200, height: 37 }, DESKTOP);
    // 100-8 = 92, 101-8 = 93 → 92; right 308 → 308; bottom 146 → 148.
    expect(hole).toEqual({ x: 92, y: 92, width: 216, height: 56 });
  });

  it("the plan's case: x 10 grows to 2, snaps to 0 and is kept 4 px in for the ring", () => {
    const hole = holeFor({ x: 10, y: 101, width: 200, height: 37 }, DESKTOP);
    expect(hole).toEqual({ x: RING_REACH, y: 92, width: 220 - RING_REACH, height: 56 });
    expect(RING_REACH).toBe(4);
    for (const n of Object.values(hole ?? {})) expect(onGrid(n)).toBe(true);
  });

  it("always contains the anchor grown by 8 px, give or take the grid, away from the edges", () => {
    const rect = { x: 57.3, y: 211.6, width: 181.2, height: 35.9 };
    const hole = holeFor(rect, DESKTOP);
    if (!hole) throw new Error("expected a hole");
    expect(hole.x).toBeLessThanOrEqual(rect.x - 8);
    expect(hole.y).toBeLessThanOrEqual(rect.y - 8);
    expect(hole.x + hole.width).toBeGreaterThanOrEqual(rect.x + rect.width + 8);
    expect(hole.y + hole.height).toBeGreaterThanOrEqual(rect.y + rect.height + 8);
    expect(rect.x - 8 - hole.x).toBeLessThan(4);
    expect(hole.y + hole.height - (rect.y + rect.height + 8)).toBeLessThan(4);
  });

  it("clamps a rect partly off-screen inside the viewport, on the grid", () => {
    const hole = holeFor({ x: -30, y: -20, width: 100, height: 60 }, PHONE);
    expect(hole).toEqual({ x: 4, y: 4, width: 76, height: 44 });
    const right = holeFor({ x: 350, y: 800, width: 80, height: 80 }, PHONE);
    // 390 - 4 = 386 → 384 on the grid; 844 - 4 = 840.
    expect(right).toEqual({ x: 340, y: 792, width: 44, height: 48 });
  });

  it("returns null for a zero-size rect and for one wholly outside the viewport", () => {
    expect(holeFor({ x: 10, y: 10, width: 0, height: 20 }, DESKTOP)).toBeNull();
    expect(holeFor({ x: 10, y: 10, width: 20, height: 0 }, DESKTOP)).toBeNull();
    expect(holeFor({ x: 2000, y: 10, width: 20, height: 20 }, DESKTOP)).toBeNull();
  });

  it("a tight hole (data-tour-pad 0) on the 32 px Tools header keeps its ring off the Skills row below", () => {
    // Desktop sidebar at 1440: Tools at y 270 (32 px tall), Skills starts 2 px under it.
    const tools = { x: 12, y: 270, width: 216, height: 32 };
    const skillsTop = tools.y + tools.height + 2;
    const tight = holeFor(tools, DESKTOP, 0);
    expect(tight && tight.y + tight.height + RING_REACH).toBeLessThanOrEqual(skillsTop + 4);
    const loose = holeFor(tools, DESKTOP);
    expect(loose && loose.y + loose.height).toBeGreaterThan(skillsTop);
  });

  it("takes a custom padding", () => {
    expect(holeFor({ x: 100, y: 100, width: 40, height: 40 }, DESKTOP, 0)).toEqual({
      x: 100,
      y: 100,
      width: 40,
      height: 40,
    });
  });
});

describe("cardPlacement", () => {
  it("is bottom for a hole in the top half", () => {
    expect(cardPlacement({ x: 4, y: 60, width: 200, height: 48 }, 300, PHONE)).toBe("bottom");
  });

  it("is top when the hole's bottom edge is below viewport height − card height", () => {
    expect(cardPlacement({ x: 4, y: 520, width: 200, height: 48 }, 300, PHONE)).toBe("top");
    // Exactly at the card's top edge still fits above it.
    expect(cardPlacement({ x: 4, y: 496, width: 200, height: 48 }, 300, PHONE)).toBe("bottom");
  });

  it("is bottom without a hole", () => {
    expect(cardPlacement(null, 300, PHONE)).toBe("bottom");
  });
});
