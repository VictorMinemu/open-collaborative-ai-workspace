import type {
  HrAnomaly,
  HrEngineOutput,
  HrHistory,
  HrLine,
  HrMe,
  HrMonthView,
  HrPerson,
} from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { attentionText } from "./month-kind";
import {
  anomaliesText,
  calcText,
  convertText,
  dayName,
  fxRateText,
  HR_TEXT_MAX,
  historyText,
  meText,
  monthManagerText,
  monthSummaryText,
  peopleCountsText,
  peopleText,
  periodName,
  simulateText,
  termsText,
} from "./text";

/**
 * 07.19-15 (D-21, D-29, spec §2; ADR-0054): the HR agent's answers are server-rendered sentences: every amount
 * formatted (never raw minor units), every breakdown the engine's verbatim, every answer within the contract's
 * 4,000 characters (long lists cut with "… and N more"). All names and amounts are fictional.
 */

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ROUTE = id(9000);
const GROUP = id(8000);

const line = (n: number, over: Partial<HrLine> = {}): HrLine => ({
  personId: id(n),
  routeId: ROUTE,
  kind: "base",
  amountMinor: 124_000 + n,
  currency: "USD",
  breakdown: `${(1180 + n / 100).toFixed(2)} USD monthly`,
  source: "terms",
  ...over,
});

const person = (n: number): HrPerson => ({
  id: id(n),
  userId: null,
  displayName: `Person Number ${n} With A Fairly Long Display Name`,
  status: "active",
  startDate: "2026-01-01",
  endDate: null,
  groupIds: [GROUP],
  notes: "",
  createdAt: "2026-01-01T00:00:00.000Z",
});

/** A 60-person month on one route. */
function bigMonth(): HrMonthView {
  const people = Array.from({ length: 60 }, (_, i) => i + 1);
  return {
    id: id(7000),
    period: "2026-12",
    status: "proposed",
    buildSeq: 1,
    confirmationSeq: 0,
    builtAt: "2026-12-24T08:00:00.000Z",
    confirmedAt: null,
    closedAt: null,
    headcount: 60,
    routes: [
      {
        routeId: ROUTE,
        kind: "via_intermediary",
        headcount: 60,
        pay: { USD: 7_081_830 },
        funding: {
          currency: "EUR",
          counterValueMinor: 6_514_934,
          commissionMinor: 32_575,
          totalMinor: 6_547_509,
          quoteId: id(6000),
          breakdown: [
            "70,818.30 USD ÷ 1.087015 (EUR/USD, Airwallex, 24 Dec 2026 09:00) = 65,149.34 EUR",
            "0.5 % × 65,149.34 EUR = 325.75 EUR",
          ],
        },
        fundingStatus: "ok",
        name: "Provider",
        payByDay: 28,
        people: people.map((n) => ({
          personId: id(n),
          displayName: person(n).displayName,
          lines: [
            line(n),
            line(n, { kind: "bonus", amountMinor: 10_000, breakdown: "Bonus for 2026-12: release" }),
          ],
          totals: { USD: 128_000 + n },
          previous: null,
        })),
      },
    ],
    unrouted: [],
    anomalies: [{ code: "raise_due", personId: id(1), routeId: ROUTE }],
    dueSteps: [],
    withoutTerms: [],
    approval: null,
    snapshotHash: null,
  } as HrMonthView;
}

/** Raw minor units (5+ digits with no grouping comma or decimal point next to them) never appear in an answer. */
function expectNoRawNumbers(text: string): void {
  // Uuids are ids, not amounts: strip them first.
  const withoutIds = text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "");
  expect(withoutIds.match(/(?<![\d.,])\d{5,}(?![\d.,])/g) ?? []).toEqual([]);
}

describe("formatting", () => {
  it("dates and periods in words", () => {
    expect(dayName("2026-01-01")).toBe("1 Jan 2026");
    expect(dayName("2026-11-28T10:00:00.000Z")).toBe("28 Nov 2026");
    expect(periodName("2026-12")).toBe("December 2026");
  });

  it("terms read as a sentence, invoice terms without an amount", () => {
    expect(
      termsText({ basis: "monthly", amountMinor: 124_000, currency: "USD", effectiveFrom: "2026-01-01" }),
    ).toBe("1,240.00 USD a month from 1 Jan 2026");
    expect(
      termsText({ basis: "daily", amountMinor: 7_000, currency: "EUR", effectiveFrom: "2026-03-01" }),
    ).toBe("70.00 EUR a day from 1 Mar 2026");
    expect(
      termsText({ basis: "invoice", amountMinor: null, currency: "EUR", effectiveFrom: "2026-03-01" }),
    ).toBe("paid by invoice in EUR from 1 Mar 2026");
  });
});

describe("bounds (HR_TOOL_LIMITS.textMaxChars)", () => {
  it("a 60-person month is cut with '… and N more' and stays within 4,000 characters", () => {
    const text = monthManagerText(bigMonth());
    expect(text.length).toBeLessThanOrEqual(HR_TEXT_MAX);
    expect(text).toMatch(/… and \d+ more/);
    expect(text).toContain("Needs attention: a raise step waits for approval");
    expectNoRawNumbers(text);
  });

  it("every list renderer stays within the bound with many rows", () => {
    const people = Array.from({ length: 300 }, (_, i) => person(i + 1));
    const groups = new Map([[GROUP, "LatAm"]]);
    const many: HrMe = {
      person: { ...people[0]!, userId: id(5000) },
      currentTerms: null,
      payments: Array.from({ length: 24 }, (_, i) => ({
        payoutId: id(100 + i),
        monthId: id(200 + i),
        period: `2025-${String((i % 12) + 1).padStart(2, "0")}`,
        routeName: "Provider",
        amountMinor: 124_000,
        currency: "USD" as const,
        status: "paid" as const,
        paidAt: "2025-01-28T10:00:00.000Z",
      })),
    };
    const history: HrHistory = {
      personId: id(1),
      periods: Array.from({ length: 12 }, (_, i) => ({
        period: `2025-${String(i + 1).padStart(2, "0")}`,
        monthId: id(300 + i),
        confirmationSeq: 1,
        lines: Array.from({ length: 50 }, (_, j) => line(j)),
        payouts: [],
      })),
    };
    const lines = Array.from({ length: 200 }, (_, j) => line(j));
    const texts = [
      peopleText(people, groups),
      peopleCountsText(people, groups),
      meText(many, groups),
      historyText("Person Number 1", history, 12),
      calcText({ name: "Person Number 1", period: "2026-12", lines, anomalies: [] }),
      simulateText({ name: "Person Number 1", period: "2026-12", lines, anomalies: [] }),
      monthSummaryText({
        period: "2026-12",
        status: "proposed",
        fields: Array.from({ length: 12 }, (_, i) => ({ label: `Route ${i}`, value: "x".repeat(500) })),
      }),
    ];
    for (const text of texts) {
      expect(text.length).toBeLessThanOrEqual(HR_TEXT_MAX);
      expectNoRawNumbers(text);
    }
    expect(texts[0]).toMatch(/… and \d+ more/);
  });
});

describe("answers", () => {
  it("calc: the breakdown verbatim and the total per currency", () => {
    const text = calcText({
      name: "Mara Quill",
      period: "2026-12",
      lines: [line(0, { amountMinor: 124_000, breakdown: "1,240.00 USD monthly" })],
      anomalies: [],
    });
    expect(text).toContain("Pay: 1,240.00 USD (1,240.00 USD monthly)");
    expect(text).toContain("Total 1,240.00 USD");
    expectNoRawNumbers(text);
  });

  it("simulate: one line reads 'breakdown = amount'", () => {
    const text = simulateText({
      name: "Mara Quill",
      period: "2026-12",
      lines: [line(0, { amountMinor: 154_000, currency: "EUR", breakdown: "22 days × 70.00 EUR" })],
      anomalies: [],
    });
    expect(text.split("\n")[0]).toBe("Simulation, not saved: 22 days × 70.00 EUR = 1,540.00 EUR");
  });

  it("people outside a DM: counts only, never a name", () => {
    const text = peopleCountsText([person(1), person(2)], new Map([[GROUP, "LatAm"]]));
    expect(text).toContain("2 people in HR.");
    expect(text).toContain("By group: LatAm 2.");
    expect(text).not.toContain("Person Number");
  });

  it("convert and fx rate: the engine's format, the rate as the source gave it", () => {
    const quote = {
      base: "EUR",
      quote: "USD",
      rate: "1.087015",
      label: "Airwallex, 24 Dec 2026 09:00",
    } as const;
    expect(
      convertText({
        amountMinor: 100_000,
        from: "USD",
        to: "EUR",
        resultMinor: 91_995,
        operation: "divide",
        quote,
      }),
    ).toBe("1,000.00 USD ÷ 1.087015 (EUR/USD, Airwallex, 24 Dec 2026 09:00) = 919.95 EUR");
    const rate = fxRateText({ quote, fresh: false });
    expect(rate).toContain(
      "Rate in use: EUR/USD 1.087015: 1 EUR = 1.087015 USD (Airwallex, 24 Dec 2026 09:00).",
    );
    expectNoRawNumbers(rate);
  });
});

describe("time anomalies in words (07.20, D-24)", () => {
  const anomaly = (code: HrAnomaly["code"], n: number): HrAnomaly => ({
    code,
    personId: id(n),
    routeId: null,
  });
  const output = (anomalies: HrAnomaly[]): HrEngineOutput => ({
    period: "2031-01",
    lines: [],
    anomalies,
    dueSteps: [],
    withoutTerms: [],
    routes: [],
  });

  it("the month card counts each time code, singular and plural", () => {
    expect(
      attentionText(
        output([
          anomaly("unclosed_day", 1),
          anomaly("no_entry", 1),
          anomaly("no_entry", 2),
          anomaly("long_break", 3),
          anomaly("hours_over", 3),
          anomaly("invalid_sequence", 4),
        ]),
      ),
    ).toBe(
      "2 days without a clock entry · 1 unclosed day · 1 long break · 1 week over the expected hours · 1 day with clock entries out of order",
    );
    expect(attentionText(output([anomaly("long_day", 1), anomaly("long_day", 2)]))).toBe("2 long days");
    expect(attentionText(output([anomaly("hours_under", 1)]))).toBe("1 week under the expected hours");
  });

  it("the agent words every time code", () => {
    expect(anomaliesText([anomaly("unclosed_day", 1), anomaly("no_terms", 1)])).toBe(
      "Needs attention: no pay terms; the day has no clock-out",
    );
    const codes = [
      "no_entry",
      "long_day",
      "long_break",
      "hours_over",
      "hours_under",
      "invalid_sequence",
    ] as const;
    expect(anomaliesText(codes.map((code) => anomaly(code, 1)))).toBe(
      "Needs attention: a working day has no clock entry; a day over the long-day limit; a break over the long-break limit; a week over the expected hours; a week under the expected hours; clock entries out of order",
    );
  });
});
