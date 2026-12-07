import { describe, expect, it } from "vitest";
import {
  basisLabel,
  dateLabel,
  instantDateLabel,
  payoutStatusLabel,
  periodLabel,
  routeKindLabel,
  termsAmountLine,
  timePolicyLabel,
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
    expect(termsAmountLine({ basis: "monthly", amountMinor: 118000, currency: "USD" })).toBe(
      "1,180.00 USD a month",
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
