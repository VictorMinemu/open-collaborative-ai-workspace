import { expect, it } from "vitest";
import { quoteExcerpt } from "./quotes";

it("bounds by grapheme and UTF-16, never truncates inside a cluster or exposes concealed targets", () => {
  const glyph = "👩‍🔬";
  const result = quoteExcerpt(` **Hello**\n [Label](https://hidden.test/abc)\n ${glyph.repeat(300)}`);
  expect(result.startsWith("Hello Label ")).toBe(true);
  expect(result.length).toBeLessThanOrEqual(640);
  expect(result.replace("Hello Label ", "").replaceAll(glyph, "")).toBe("…");
  expect(quoteExcerpt(`x${"\u0301".repeat(4000)}`)).toBe("…");
  expect(quoteExcerpt("<!-- hidden -->\n")).toBe("");
  expect(quoteExcerpt("First <!-- internal\nnotes --> last")).toBe("First last");
  expect(quoteExcerpt("First <!-- unfinished")).toBe("First");
});
