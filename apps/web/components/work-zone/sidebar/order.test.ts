import { SIDEBAR_ORDER_ITEMS_MAX } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { inOrder, moveStep, moveToSlot, orderToSave, slotAt } from "./order";

/** ADR-0174: the pure rules of a person's own order in the Work Zone sidebar. */

const id = (x: string) => x;

describe("the saved order over the automatic one", () => {
  it("changes nothing without a saved order", () => {
    expect(inOrder(["b", "a"], undefined, id, "first")).toEqual(["b", "a"]);
    expect(inOrder(["b", "a"], [], id, "last")).toEqual(["b", "a"]);
  });

  it("keeps placed rows, and puts the others above or below them in their automatic order", () => {
    expect(inOrder(["new2", "a", "new1", "b"], ["b", "gone", "a"], id, "first")).toEqual([
      "new2",
      "new1",
      "b",
      "a",
    ]);
    expect(inOrder(["a", "x", "b"], ["b", "a"], id, "last")).toEqual(["b", "a", "x"]);
  });
});

describe("moving a row", () => {
  const list = ["a", "b", "c", "d"];
  it("goes to a gap; the two gaps beside it are no move", () => {
    expect(moveToSlot(list, "a", 4)).toEqual(["b", "c", "d", "a"]);
    expect(moveToSlot(list, "d", 0)).toEqual(["d", "a", "b", "c"]);
    expect(moveToSlot(list, "b", 3)).toEqual(["a", "c", "b", "d"]);
    expect(moveToSlot(list, "b", 1)).toBeNull();
    expect(moveToSlot(list, "b", 2)).toBeNull();
    expect(moveToSlot(list, "gone", 0)).toBeNull();
    expect(moveToSlot(list, "a", 5)).toBeNull();
  });

  it("steps up and down, and stops at the ends", () => {
    expect(moveStep(list, "b", "up")).toEqual(["b", "a", "c", "d"]);
    expect(moveStep(list, "b", "down")).toEqual(["a", "c", "b", "d"]);
    expect(moveStep(list, "a", "up")).toBeNull();
    expect(moveStep(list, "d", "down")).toBeNull();
    expect(moveStep(list, "gone", "down")).toBeNull();
  });
});

describe("what is saved", () => {
  it("is what is drawn, then what is behind the cap", () => {
    expect(orderToSave(["c", "a"], ["x", "y"], undefined)).toEqual(["c", "a", "x", "y"]);
  });

  it("keeps the place of what is not here now, after the row it followed", () => {
    expect(orderToSave(["b", "a"], ["c"], ["s0", "a", "s1", "s2", "b", "c", "s3"])).toEqual([
      "s0",
      "b",
      "a",
      "s1",
      "s2",
      "c",
      "s3",
    ]);
  });

  it("never passes the limit: what is not here leaves first", () => {
    const old = Array.from({ length: SIDEBAR_ORDER_ITEMS_MAX }, (_, i) => `old${i}`);
    const saved = orderToSave(["a", "b"], ["c"], ["b", ...old, "a"]);
    expect(saved).toHaveLength(SIDEBAR_ORDER_ITEMS_MAX);
    expect(saved.filter((x) => !x.startsWith("old"))).toEqual(["a", "b", "c"]);
    const many = Array.from({ length: SIDEBAR_ORDER_ITEMS_MAX + 5 }, (_, i) => `n${i}`);
    expect(orderToSave(many, [], [])).toEqual(many.slice(0, SIDEBAR_ORDER_ITEMS_MAX));
  });
});

describe("the gap under the pointer", () => {
  const blocks = [
    { top: 100, bottom: 130 },
    { top: 130, bottom: 230 },
    { top: 230, bottom: 260 },
  ];
  it("is decided by the middle of what each row carries", () => {
    expect(slotAt(blocks, 101)).toBe(0);
    expect(slotAt(blocks, 120)).toBe(1);
    expect(slotAt(blocks, 175)).toBe(1);
    expect(slotAt(blocks, 185)).toBe(2);
    expect(slotAt(blocks, 259)).toBe(3);
  });
  it("is none away from the list: another project's rows are not a target", () => {
    expect(slotAt(blocks, 85)).toBe(0);
    expect(slotAt(blocks, 70)).toBeNull();
    expect(slotAt(blocks, 275)).toBe(3);
    expect(slotAt(blocks, 300)).toBeNull();
    expect(slotAt([], 100)).toBeNull();
  });
});
