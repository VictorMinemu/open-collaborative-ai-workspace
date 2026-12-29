import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { textScale } from "./postcss-text-scale.mjs";

const scaled = (prop: string, value: string) => {
  const decl = { prop, value };
  textScale().Declaration(decl);
  return decl.value;
};

it("a person's text size reaches the text sizes written in px, and nothing else (ADR-0163)", () => {
  expect(scaled("font-size", "13px")).toBe("calc(13px * var(--ocw-text-scale, 1))");
  expect(scaled("line-height", "18.5px")).toBe("calc(18.5px * var(--ocw-text-scale, 1))");
  expect(scaled("--tw-leading", "18px")).toBe("calc(18px * var(--ocw-text-scale, 1))");
  expect(scaled("font-size", "0.875rem")).toBe("0.875rem");
  expect(scaled("line-height", "1.5")).toBe("1.5");
  expect(scaled("width", "13px")).toBe("13px");
  // Once: a second pass leaves it.
  expect(scaled("font-size", scaled("font-size", "13px"))).toBe(scaled("font-size", "13px"));
});

it("a phone's fields stay at 16 px in the small size: under that, taking the focus zooms the page", () => {
  const css = readFileSync(new URL("../app/appearance.css", import.meta.url), "utf8");
  const size = css.match(/:is\(input, textarea[^{]*\{\s*font-size: ([^;]+);/)?.[1] as string;
  expect(size).toContain("16px");
  expect(scaled("font-size", size)).toBe(size);
});
