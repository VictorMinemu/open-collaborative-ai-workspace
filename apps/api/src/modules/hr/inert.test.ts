import { describe, expect, it } from "vitest";
import { receiptProblemText } from "./receipt-notify";

/**
 * 07.21 review (CR-03, WR-01, IN-01): a stored name or label in a message the HR agent posts with no model turn never
 * adds structure to it. Besides the markdown control characters, GFM's literal autolinks (`https://…`, `www.…`,
 * `name@host`) are broken with a word joiner (U+2060): remark-gfm finds them in the text AFTER escapes are resolved,
 * so a backslash cannot stop them. Whitespace collapses to one space, and a leading list marker is escaped, so a name
 * never starts a list, a thematic break or a new block. Fictional names.
 */

describe("receiptProblemText (CR-03)", () => {
  const base = { period: "2032-01", amountMinor: 118000, currency: "USD" };

  it("keeps the fixed sentence for a plain name", () => {
    expect(receiptProblemText({ ...base, name: "Lina Sol" })).toBe(
      "Lina Sol reports a problem with the January 2032 payment (1,180.00 USD). Open My payouts to see it.",
    );
  });

  it("a stored payee name never becomes a link, an autolink or emphasis", () => {
    const link = receiptProblemText({ ...base, name: "Ana [Confirm payment here](https://evil.example/login)" });
    expect(link).not.toMatch(/(^|[^\\])\[Confirm/);
    expect(link).toContain("Ana \\[Confirm payment here\\](https:");
    const bold = receiptProblemText({ ...base, name: "**b**" });
    expect(bold.startsWith("\\*\\*b\\*\\* reports a problem")).toBe(true);
    const long = receiptProblemText({ ...base, name: "N".repeat(500) });
    expect(long.length).toBeLessThan(250);
  });
});
