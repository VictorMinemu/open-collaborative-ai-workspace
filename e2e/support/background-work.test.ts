import { expect, it } from "vitest";
import { BACKGROUND_SCREENS, backgroundScreenshots, checkCapture } from "./background-work";

it("uses all 21 reviewed stems and four variants exactly once, rejecting empty evidence", () => {
  expect(BACKGROUND_SCREENS).toHaveLength(21);
  expect(new Set(backgroundScreenshots())).toHaveLength(84);
  expect(backgroundScreenshots()).toContain("0732-helpers-parallel-390-dark.png");
  expect(() => checkCapture(Buffer.alloc(0))).toThrow();
  expect(() => checkCapture(Buffer.from("not an image"))).toThrow();
});
