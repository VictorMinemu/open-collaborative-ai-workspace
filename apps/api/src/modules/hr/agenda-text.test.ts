import { describe, expect, it } from "vitest";
import { effectiveChaseDate } from "./agenda";
import { chaseRowText, chaseText, receiptReminderText } from "./agenda-text";

/**
 * 07.21-10 (D-03, D-40, D-41, PD-11): the month's agenda in words. The chase date of a period is the route's chase day
 * (else the organization's) clamped to the month's last day, so a 31 still fires in February and in 30-day months. The
 * chase message lists only the reader's own unmarked rows, with route names and payee labels only (never a note) and
 * the link to My payouts. Every name and amount is fictional.
 */

describe("effectiveChaseDate (Pitfall 2: short months)", () => {
  it("clamps the chase day to the month's last day", () => {
    expect(effectiveChaseDate("2027-02", 31)).toBe("2027-02-28");
    expect(effectiveChaseDate("2027-04", 31)).toBe("2027-04-30");
    expect(effectiveChaseDate("2028-02", 29)).toBe("2028-02-29");
    expect(effectiveChaseDate("2027-03", 29)).toBe("2027-03-29");
    expect(effectiveChaseDate("2027-03", 1)).toBe("2027-03-01");
    expect(effectiveChaseDate("2027-12", 31)).toBe("2027-12-31");
  });
});

describe("chaseText (D-03, D-41)", () => {
  it("one row reads as one sentence with the link to My payouts", () => {
    expect(
      chaseText({
        name: "Ada",
        period: "2032-01",
        rows: [
          { kind: "payout", payee: "Lina Sol", amountMinor: 124000, currency: "USD", route: "Provider" },
        ],
      }),
    ).toBe(
      "Ada, for January 2032 you still have to mark: Provider — pay Lina Sol 1,240.00 USD. Open My payouts: /hr/payouts",
    );
  });

  it("several rows read one line each", () => {
    expect(
      chaseText({
        name: "Ines",
        period: "2032-01",
        rows: [
          {
            kind: "funding_receive",
            counterpart: "Pau Vidal",
            amountMinor: 760293,
            currency: "EUR",
            route: "Provider",
          },
          { kind: "payout", payee: "Lina Sol", amountMinor: 124000, currency: "USD", route: "Provider" },
        ],
      }),
    ).toBe(
      [
        "Ines, for January 2032 you still have to mark:",
        "Provider — confirm what arrived from Pau Vidal (7,602.93 EUR).",
        "Provider — pay Lina Sol 1,240.00 USD.",
        "Open My payouts: /hr/payouts",
      ].join("\n"),
    );
  });

  it("funding rows name the counterpart; a funding still waiting for its rate has no amount", () => {
    expect(
      chaseRowText({
        kind: "funding_send",
        counterpart: "Ines Mar",
        amountMinor: 760293,
        currency: "EUR",
        route: "Provider",
      }),
    ).toBe("Provider — send 7,602.93 EUR to Ines Mar.");
    expect(
      chaseRowText({
        kind: "funding_send",
        counterpart: "Ines Mar",
        amountMinor: null,
        currency: "EUR",
        route: "Provider",
      }),
    ).toBe("Provider — send the funding to Ines Mar (waiting for the rate).");
  });

  it("stored names and labels are markdown-inert and bounded: never a link, an image or emphasis", () => {
    const text = chaseText({
      name: "[x](https://evil)",
      period: "2032-01",
      rows: [
        {
          kind: "payout",
          payee: "![i](u)",
          amountMinor: 100,
          currency: "EUR",
          route: "**Bold** <b>",
        },
        {
          kind: "funding_send",
          counterpart: "_x_ `y` ~z~ | #h",
          amountMinor: 100,
          currency: "EUR",
          route: "R",
        },
      ],
    });
    expect(text).toContain("\\[x\\](https:\u2060//evil), for January 2032");
    expect(text).toContain("\\*\\*Bold\\*\\* \\<b\\> — pay \\!\\[i\\](u) 1.00 EUR.");
    expect(text).toContain("R — send 1.00 EUR to \\_x\\_ \\`y\\` \\~z\\~ \\| \\#h.");
    expect(text).not.toMatch(/(^|[^\\])\[x\]/);
    const long = chaseRowText({
      kind: "payout",
      payee: "P".repeat(500),
      amountMinor: 100,
      currency: "EUR",
      route: "R".repeat(500),
    });
    expect(long.length).toBeLessThan(300);
    expect(long).toContain("…");
  });

  it("a row of an earlier month names its month", () => {
    expect(
      chaseRowText({
        kind: "payout",
        payee: "Lina Sol",
        amountMinor: 124000,
        currency: "USD",
        route: "Provider",
        period: "2031-12",
      }),
    ).toBe("Provider — pay Lina Sol 1,240.00 USD (December 2031).");
  });
});

describe("receiptReminderText (D-44)", () => {
  it("asks the recipient once more about their paid payout, pointing at the card and My HR", () => {
    expect(receiptReminderText({ amountMinor: 124000, currency: "USD", period: "2032-01" })).toBe(
      "Did you receive 1,240.00 USD for January 2032? Answer on the card above or in My HR › Pay.",
    );
  });
});
