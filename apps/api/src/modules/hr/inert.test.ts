import { describe, expect, it } from "vitest";
import { clip, inert, safeText } from "./inert";
import { inert as onboardingInert } from "./onboarding-text";
import { receiptProblemText } from "./receipt-notify";

/**
 * 07.21 review (CR-03, WR-01, IN-01): a stored name or label in a message the HR agent posts with no model turn never
 * adds structure to it. Besides the markdown control characters, GFM's literal autolinks (`https://…`, `www.…`,
 * `name@host`) are broken with a word joiner (U+2060): remark-gfm finds them in the text AFTER escapes are resolved,
 * so a backslash cannot stop them. Whitespace collapses to one space, and a leading list marker is escaped, so a name
 * never starts a list, a thematic break or a new block. Fictional names.
 */

const WJ = "\u2060";

describe("inert (WR-01)", () => {
  it("breaks literal autolinks: schemes, www. and e-mail addresses", () => {
    expect(inert("Pay at https://evil.example/login")).toBe(`Pay at https:${WJ}//evil.example/login`);
    expect(inert("Pay at HTTP://evil.example")).toBe(`Pay at HTTP:${WJ}//evil.example`);
    expect(inert("Pay at www.evil.example")).toBe(`Pay at www${WJ}.evil.example`);
    expect(inert("Pay at WWW.evil.example")).toBe(`Pay at WWW${WJ}.evil.example`);
    expect(inert("ana@evil.example")).toBe(`ana@${WJ}evil.example`);
    for (const v of ["https://e.x", "www.e.x", "a@e.x", "x mailto:a@e.x"]) {
      expect(inert(v)).not.toMatch(/(https?:\/\/|www\.)/i);
      expect(inert(v)).not.toMatch(/@[-\w]/);
    }
  });

  it("an entity never spells an address, and a plain & stays", () => {
    expect(inert("https&colon;//evil.example")).toBe("https\\&colon;//evil.example");
    expect(inert("ana&commat;evil.example")).toBe("ana\\&commat;evil.example");
    expect(inert("https&#58;//evil.example")).toBe("https&\\#58;//evil.example");
    expect(inert("Sol & Mar, R&D")).toBe("Sol & Mar, R&D");
  });

  it("collapses whitespace: a name never opens a new block (break, list, heading)", () => {
    expect(inert("Ana\n\n---")).toBe("Ana ---");
    expect(inert("Ana\n1. x")).toBe("Ana 1. x");
    expect(inert("Ana\r\n\t> quote")).toBe("Ana \\> quote");
    expect(inert("Ana")).not.toMatch(/\n/);
  });

  it("escapes a leading list marker", () => {
    expect(inert("- Ana")).toBe("\\- Ana");
    expect(inert("+ Ana")).toBe("\\+ Ana");
    expect(inert("1. Ana")).toBe("1\\. Ana");
    expect(inert("12) Ana")).toBe("12\\) Ana");
    expect(inert("Ana-María Ruiz 2.0")).toBe("Ana-María Ruiz 2.0");
  });

  it("keeps escaping the markdown control characters; parentheses stay", () => {
    expect(inert("[x](u) **b** _i_ `c` ~s~ | #h !<b>")).toBe(
      "\\[x\\](u) \\*\\*b\\*\\* \\_i\\_ \\`c\\` \\~s\\~ \\| \\#h \\!\\<b\\>",
    );
    expect(inert("Emergency contact (name and phone)")).toBe("Emergency contact (name and phone)");
  });

  it("is one function (IN-01): the onboarding sentences use the same one", () => {
    expect(onboardingInert).toBe(inert);
    expect(safeText("x".repeat(300), 10)).toBe(`${"x".repeat(9)}…`);
    expect(clip("abc", 10)).toBe("abc");
  });
});

describe("receiptProblemText (CR-03)", () => {
  const base = { period: "2032-01", amountMinor: 124000, currency: "USD" };

  it("keeps the fixed sentence for a plain name", () => {
    expect(receiptProblemText({ ...base, name: "Lina Sol" })).toBe(
      "Lina Sol reports a problem with the January 2032 payment (1,240.00 USD). Open My payouts to see it.",
    );
  });

  it("a stored payee name never becomes a link, an autolink or emphasis", () => {
    const link = receiptProblemText({
      ...base,
      name: "Ana [Confirm payment here](https://evil.example/login)",
    });
    expect(link).not.toMatch(/(^|[^\\])\[Confirm/);
    expect(link).not.toContain("https://");
    expect(link).toContain("Ana \\[Confirm payment here\\](https:");
    const bold = receiptProblemText({ ...base, name: "**b**" });
    expect(bold.startsWith("\\*\\*b\\*\\* reports a problem")).toBe(true);
    const long = receiptProblemText({ ...base, name: "N".repeat(500) });
    expect(long.length).toBeLessThan(250);
  });
});
