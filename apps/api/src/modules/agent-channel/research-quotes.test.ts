import { describe, expect, it } from "vitest";
import { checkReportQuotes, normQuote, quoteFound } from "./research-quotes";

describe("page evidence", () => {
  it("normalizes typographic quotes and runs of whitespace without erasing differences in case or punctuation", () => {
    expect(normQuote("  “A”  isn’t \n«B» ")).toBe('"A" isn\'t "B"');
    expect(quoteFound("The “right”   is\nhere.", 'The "right" is here.')).toBe(true);
    expect(quoteFound("The right is here.", "the right is here.")).toBe(false);
    expect(quoteFound("word", "  ")).toBe(false);
  });
  it("never verifies a span longer than the note limit", () => {
    expect(quoteFound("a".repeat(700), "a".repeat(601))).toBe(false);
    expect(quoteFound("a".repeat(700), "a".repeat(600))).toBe(true);
  });
  it("checks the actual cited page and marks unverifiable spans", () => {
    const pages = new Map([
      [1, normQuote("the published decision")],
      [2, normQuote("another decision")],
    ]);
    const out = checkReportQuotes(
      '“the published decision” [S1] and "another decision" [S1]. «missing» [S2]',
      pages,
    );
    expect(out.verified).toBe(1);
    expect(out.invalid).toBe(2);
    expect(out.text.match(/\(unverified quote\)/gu)).toHaveLength(2);
    expect(out.text).toContain("“the published decision” [S1] and");
  });
});
