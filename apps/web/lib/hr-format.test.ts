import { HrAnomalyCode } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import {
  anomalyText,
  basisLabel,
  DELTA_HIGHLIGHT_PERCENT,
  dateLabel,
  deltaItems,
  deltaMinor,
  instantDateLabel,
  lineSourceLabel,
  monthStatusLabel,
  payByLabel,
  payoutStatusLabel,
  periodLabel,
  receiptLabel,
  receivedSummary,
  routeKindLabel,
  termsAmountLine,
  timePolicyLabel,
  totalsLine,
} from "./hr-format";

/** 07.19 (D-11, D-21): the HR panel's words. Amounts only through contracts' `formatMinor`; nothing computed here. */
describe("hr-format", () => {
  it("names each pay basis in plain words", () => {
    expect(basisLabel("monthly")).toBe("a month");
    expect(basisLabel("daily")).toBe("a day");
    expect(basisLabel("hourly")).toBe("an hour");
    expect(basisLabel("per_unit")).toBe("a unit");
    expect(basisLabel("invoice")).toBe("by invoice");
  });

  it("writes periods and calendar days without a locale or a time zone", () => {
    expect(periodLabel("2026-12")).toBe("December 2026");
    expect(periodLabel("2027-01")).toBe("January 2027");
    expect(dateLabel("2026-01-01")).toBe("1 Jan 2026");
    expect(dateLabel("2031-09-30")).toBe("30 Sep 2031");
  });

  it("writes an instant's day in the given zone", () => {
    expect(instantDateLabel("2026-12-28T23:30:00.000Z", "UTC")).toBe("28 Dec 2026");
    expect(instantDateLabel("2026-12-28T23:30:00.000Z", "Europe/Madrid")).toBe("29 Dec 2026");
  });

  it("states the terms amount with formatMinor and the basis", () => {
    expect(termsAmountLine({ basis: "monthly", amountMinor: 124000, currency: "USD" })).toBe(
      "1,240.00 USD a month",
    );
    expect(termsAmountLine({ basis: "hourly", amountMinor: 300, currency: "USD" })).toBe("3.00 USD an hour");
    expect(termsAmountLine({ basis: "daily", amountMinor: 7000, currency: "CLP" })).toBe("7,000 CLP a day");
    expect(termsAmountLine({ basis: "invoice", amountMinor: null, currency: "EUR" })).toBe(
      "By invoice, in EUR",
    );
  });

  it("labels route kinds, time policies and payout states", () => {
    expect(routeKindLabel("direct")).toBe("Direct");
    expect(routeKindLabel("via_intermediary")).toBe("Via intermediary");
    expect(routeKindLabel("invoice")).toBe("By invoice");
    expect(timePolicyLabel("monitor")).toBe("Monitor only");
    expect(timePolicyLabel("deduct")).toBe("Deduct missed days");
    expect(payoutStatusLabel("pending")).toBe("Pending");
    expect(payoutStatusLabel("paid")).toBe("Paid");
    expect(payoutStatusLabel("problem")).toBe("Problem");
    expect(payoutStatusLabel("void")).toBe("Cancelled");
  });
});

/** 07.19-18 (D-07, D-11, D-21): the Month tab's words, the display-only difference and the attention items. */
describe("hr-format · month", () => {
  const ANA = "00000000-0000-4000-8000-000000000011";
  const PROVIDER = "00000000-0000-4000-8000-000000000001";
  const ctx = {
    personName: (id: string) => (id === ANA ? "Ana Ruiz" : "Unknown person"),
    routeName: (id: string) => (id === PROVIDER ? "Provider" : "a route"),
    dueSteps: [],
    fxDeviationPercent: "5",
  };

  it("names the month's statuses as the stepper does", () => {
    expect(monthStatusLabel("draft")).toBe("Draft");
    expect(monthStatusLabel("proposed")).toBe("In review");
    expect(monthStatusLabel("confirmed")).toBe("Confirmed");
    expect(monthStatusLabel("paying")).toBe("Confirmed");
    expect(monthStatusLabel("closed")).toBe("Paid");
    expect(payByLabel("2026-12", 28)).toBe("28 Dec");
    expect(totalsLine({ USD: 826450, EUR: 154000 })).toBe("8,264.50 USD · 1,540.00 EUR");
    expect(totalsLine({})).toBe("Nothing to pay");
    expect(lineSourceLabel("terms")).toBe("From terms");
    expect(lineSourceLabel("input")).toBe("From inputs");
    expect(lineSourceLabel("time")).toBe("From the clock");
    expect(lineSourceLabel("import")).toBe("Imported");
  });

  it("words a payout's receipt and the route's received count (07.21, D-24)", () => {
    expect(receiptLabel(null, "paid")).toBe("Waiting for the person's answer");
    expect(receiptLabel(undefined, "paid")).toBe("Waiting for the person's answer");
    expect(receiptLabel("received", "paid")).toBe("Received");
    expect(receiptLabel("problem", "paid")).toBe("Problem reported");
    expect(receiptLabel(null, "pending")).toBe("");
    expect(receiptLabel(null, "problem")).toBe("");
    expect(receiptLabel(null, "void")).toBe("");
    expect(receivedSummary({ done: 1, total: 2 })).toBe("Received 1 of 2");
    expect(receivedSummary({ done: 0, total: 0 })).toBe("Received 0 of 0");
  });

  it("words the time attention items with a link to the person's time (07.20, D-24)", () => {
    expect(anomalyText({ code: "no_entry", personId: ANA, routeId: null }, ctx)).toEqual({
      text: "No clock entry on a working day: Ana Ruiz",
      fix: { kind: "time", href: `/hr/time?person=${ANA}`, label: "Open time" },
    });
    expect(anomalyText({ code: "unclosed_day", personId: ANA, routeId: null }, ctx)).toEqual({
      text: "Day without a clock-out: Ana Ruiz",
      fix: { kind: "time", href: `/hr/time?person=${ANA}`, label: "Fix the day" },
    });
    expect(anomalyText({ code: "hours_under", personId: ANA, routeId: null }, ctx).text).toBe(
      "Fewer hours than expected in a week: Ana Ruiz",
    );
    expect(anomalyText({ code: "invalid_sequence", personId: null, routeId: null }, ctx)).toEqual({
      text: "Clock entries out of order: someone",
      fix: { kind: "time", href: "/hr/time", label: "Fix the day" },
    });
  });

  it("subtracts last month per currency with integers only", () => {
    expect(deltaMinor({ USD: 124000 }, { USD: 100000 })).toEqual({ USD: 18000 });
    expect(deltaMinor({ USD: 100000 }, { USD: 124000 })).toEqual({ USD: -18000 });
    expect(deltaMinor({ EUR: 5000 }, { USD: 3000 })).toEqual({ EUR: 5000, USD: -3000 });
    expect(deltaMinor({ USD: 1 }, null)).toBeNull();
  });

  it("highlights a change over 10 % of last month (|Δ| × 100 > previous × 10)", () => {
    expect(DELTA_HIGHLIGHT_PERCENT).toBe(10);
    expect(deltaItems({ USD: 124000 }, { USD: 100000 })).toEqual([
      { currency: "USD", text: "+180.00 USD", highlight: true },
    ]);
    expect(deltaItems({ USD: 103000 }, { USD: 100000 })).toEqual([
      { currency: "USD", text: "+30.00 USD", highlight: false },
    ]);
    expect(deltaItems({ USD: 110000 }, { USD: 100000 })?.[0]?.highlight).toBe(false);
    expect(deltaItems({ USD: 89999 }, { USD: 100000 })).toEqual([
      { currency: "USD", text: "-100.01 USD", highlight: true },
    ]);
    expect(deltaItems({ USD: 100000 }, { USD: 100000 })).toEqual([
      { currency: "USD", text: "No change", highlight: false },
    ]);
    expect(deltaItems({ EUR: 100 }, { USD: 100 })?.map((d) => d.highlight)).toEqual([true, true]);
    expect(deltaItems({ USD: 1 }, null)).toBeNull();
  });

  it("puts every attention item in words with a way to fix it", () => {
    expect(anomalyText({ code: "no_terms", personId: ANA, routeId: null }, ctx)).toEqual({
      text: "No pay terms: Ana Ruiz",
      fix: { kind: "person", href: `/hr/people/${ANA}?tab=terms`, label: "Add terms" },
    });
    expect(anomalyText({ code: "fx_missing", personId: null, routeId: PROVIDER }, ctx)).toEqual({
      text: "Exchange rate missing for Provider — the payer was asked",
      fix: { kind: "rate", routeId: PROVIDER, label: "Enter rate" },
    });
    expect(anomalyText({ code: "fx_deviation", personId: null, routeId: PROVIDER }, ctx).text).toBe(
      "Rate jumped more than 5 % on Provider",
    );
    expect(anomalyText({ code: "invoice_missing", personId: ANA, routeId: PROVIDER }, ctx)).toEqual({
      text: "Invoice missing: Ana Ruiz",
      fix: { kind: "person", href: `/hr/people/${ANA}?tab=inputs`, label: "Enter invoice" },
    });
    expect(anomalyText({ code: "route_no_payer", personId: null, routeId: PROVIDER }, ctx)).toEqual({
      text: "No payer on Provider",
      fix: { kind: "settings", href: "/hr/settings", label: "Set a payer" },
    });
    const step = {
      personId: ANA,
      ruleId: "00000000-0000-4000-8000-000000000099",
      effectiveOn: "2026-12-15",
      levelName: "Expert",
      amountMinor: 130000,
      currency: "USD" as const,
      requiresApproval: true,
      applied: false,
    };
    expect(
      anomalyText({ code: "raise_due", personId: ANA, routeId: null }, { ...ctx, dueSteps: [step] }).text,
    ).toBe("Raise to approve: Ana Ruiz (Expert from 15 Dec)");
    expect(
      anomalyText(
        { code: "raise_due", personId: ANA, routeId: null },
        { ...ctx, dueSteps: [{ ...step, levelName: null }] },
      ).text,
    ).toBe("Raise to approve: Ana Ruiz (1,300.00 USD from 15 Dec)");
    for (const code of HrAnomalyCode.options) {
      const out = anomalyText({ code, personId: ANA, routeId: PROVIDER }, ctx);
      expect(out.text.length).toBeGreaterThan(5);
      expect(out.fix.label.length).toBeGreaterThan(2);
    }
  });
});
