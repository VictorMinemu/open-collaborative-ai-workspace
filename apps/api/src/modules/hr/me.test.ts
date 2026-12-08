import type { HrTerms } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { termsInForce } from "./me";

/**
 * Code review IN-01 (07.19): `termsInForce` is the engine's rule whatever order the rows come in. `ocw_hr_simulate`
 * passes the engine input's terms, which the loader reads in id order, so a row backdated later must not win over a
 * row that started after it. Every amount is fictional.
 */

const PERSON = "00000000-0000-4000-8000-000000000001";
const ROUTE_A = "00000000-0000-4000-8000-0000000000a1";
const ROUTE_B = "00000000-0000-4000-8000-0000000000b1";

function terms(id: string, effectiveFrom: string, createdAt: string, extra: Partial<HrTerms> = {}): HrTerms {
  return {
    id,
    personId: PERSON,
    effectiveFrom,
    basis: "monthly",
    amountMinor: 100_000,
    currency: "EUR",
    perKmMinor: null,
    routeId: ROUTE_A,
    paidVacations: false,
    paidHolidays: false,
    timePolicy: null,
    reason: "",
    corrects: null,
    fromRaiseRuleId: null,
    raiseStepOn: null,
    createdBy: null,
    createdByAgentId: null,
    createdAt,
    ...extra,
  };
}

describe("termsInForce (IN-01)", () => {
  const current = terms("00000000-0000-4000-8000-000000000011", "2026-06-01", "2026-05-20T10:00:00Z", {
    routeId: ROUTE_B,
    paidVacations: true,
  });
  // Entered later (a larger id) but effective earlier: a backdated row.
  const backdated = terms("00000000-0000-4000-8000-000000000022", "2026-01-01", "2026-11-02T10:00:00Z");

  it("picks the row that started last on or before the date, whatever the input order", () => {
    for (const order of [
      [current, backdated],
      [backdated, current],
    ]) {
      expect(termsInForce(order, "2026-12-31")?.id).toBe(current.id);
      expect(termsInForce(order, "2026-03-01")?.id).toBe(backdated.id);
      expect(termsInForce(order, "2025-12-31")).toBeNull();
    }
  });

  it("two rows of the same day: the one entered last wins; a corrected row drops out", () => {
    const sameDay = terms("00000000-0000-4000-8000-000000000033", "2026-06-01", "2026-06-15T10:00:00Z");
    expect(termsInForce([sameDay, current], "2026-12-31")?.id).toBe(sameDay.id);
    const fix = terms("00000000-0000-4000-8000-000000000044", "2026-06-01", "2026-06-16T10:00:00Z", {
      corrects: sameDay.id,
    });
    expect(termsInForce([fix, current, sameDay], "2026-12-31")?.id).toBe(fix.id);
  });
});
