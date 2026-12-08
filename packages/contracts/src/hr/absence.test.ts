import { describe, expect, it } from "vitest";
import {
  absenceBalance,
  absenceUnits,
  absenceWorkingDays,
  balanceYearBounds,
  balanceYearOf,
  entitlementHalves,
  formatHalves,
  HR_BUILTIN_ABSENCE_TYPES,
  HrAbsence,
  HrAbsenceCalendar,
  HrAbsenceCreate,
  HrAbsenceListItem,
  HrAbsencePolicy,
  HrAbsencePolicyPut,
  HrAbsencePreview,
  HrAbsenceTypeCreate,
  HrAbsenceTypePatch,
  HrBalance,
  HrMyAbsences,
} from "./absence";

/**
 * 07.20 (D-28, D-29, D-41, PD-11 … PD-15): absences count in half days, one function for every tier. The balance is
 * entitlement + carry − approved, and requests are shown apart; an unset allowance is never turned into a number.
 */

const MON_FRI = { workDays: [1, 2, 3, 4, 5], dailyMinutes: 480 } as const;
const NO_HOLIDAYS: ReadonlySet<string> = new Set();
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;

const range = (from: string, to: string, extra: Partial<{ halfStart: boolean; halfEnd: boolean }> = {}) => ({
  from,
  to,
  halfStart: false,
  halfEnd: false,
  schedule: MON_FRI,
  holidays: NO_HOLIDAYS,
  ...extra,
});

describe("absenceWorkingDays / absenceUnits (PD-15)", () => {
  it("counts a Mon–Fri week as 10 halves, 9 with halfEnd and 8 with a holiday on Wednesday", () => {
    expect(absenceUnits(range("2026-03-02", "2026-03-06"))).toBe(10);
    expect(absenceUnits(range("2026-03-02", "2026-03-06", { halfEnd: true }))).toBe(9);
    expect(absenceUnits({ ...range("2026-03-02", "2026-03-06"), holidays: new Set(["2026-03-04"]) })).toBe(8);
  });

  it("lists Mon, Tue, Thu whole and Fri half when Wednesday is a holiday and the last day is half", () => {
    const input = {
      ...range("2026-03-02", "2026-03-06", { halfEnd: true }),
      holidays: new Set(["2026-03-04"]),
    };
    expect(absenceWorkingDays(input)).toEqual([
      { date: "2026-03-02", halves: 2 },
      { date: "2026-03-03", halves: 2 },
      { date: "2026-03-05", halves: 2 },
      { date: "2026-03-06", halves: 1 },
    ]);
    expect(absenceUnits(input)).toBe(7);
  });

  it("counts a weekend-only range as nothing and a half flag on a non-working boundary removes nothing", () => {
    expect(absenceUnits(range("2026-03-07", "2026-03-08"))).toBe(0);
    expect(absenceUnits(range("2026-03-07", "2026-03-09", { halfStart: true }))).toBe(2);
  });

  it("counts a single working day with halfStart as one half", () => {
    expect(absenceUnits(range("2026-03-02", "2026-03-02", { halfStart: true }))).toBe(1);
    expect(absenceUnits(range("2026-03-02", "2026-03-02", { halfEnd: true }))).toBe(1);
  });

  it("follows the schedule's weekdays (a Sat-only worker)", () => {
    const input = { ...range("2026-03-02", "2026-03-08"), schedule: { workDays: [6], dailyMinutes: 480 } };
    expect(absenceWorkingDays(input)).toEqual([{ date: "2026-03-07", halves: 2 }]);
  });

  it("refuses a range that runs backwards or past 366 days", () => {
    expect(() => absenceUnits(range("2026-03-06", "2026-03-02"))).toThrow(RangeError);
    expect(() => absenceUnits(range("2026-01-01", "2027-01-02"))).toThrow(RangeError);
    expect(absenceUnits(range("2026-01-01", "2027-01-01"))).toBe(2 * 262);
  });
});

describe("absenceBalance, upfront (PD-13, PD-14)", () => {
  const policy = {
    daysPerYearHalves: 44,
    accrual: "upfront" as const,
    carryOverCapHalves: 10,
    yearStartMonth: 1,
  };
  const base = {
    typeKey: "vacation",
    year: 2026,
    asOf: "2026-06-15",
    employment: { startDate: "2020-01-01", endDate: null },
    previousApprovedHalves: 40,
    approvedHalves: 6,
    requestedHalves: 4,
  };

  it("adds the capped carry, subtracts approved and shows requests apart", () => {
    expect(absenceBalance({ ...base, policy })).toEqual({
      typeKey: "vacation",
      year: 2026,
      set: true,
      entitlementHalves: 44,
      carryHalves: 4,
      approvedHalves: 6,
      requestedHalves: 4,
      remainingHalves: 42,
      afterRequestedHalves: 38,
    });
  });

  it("gives 21 days left and 19 after requests for 22 days a year, 2 carried (cap 5), 3 approved, 2 requested", () => {
    const balance = absenceBalance({
      ...base,
      policy: { ...policy, carryOverCapHalves: 10 },
      previousApprovedHalves: 40,
      approvedHalves: 6,
      requestedHalves: 4,
    });
    expect(balance.set && balance.remainingHalves).toBe(42);
    expect(balance.set && balance.afterRequestedHalves).toBe(38);
  });

  it("is not set when the policy has no allowance, and invents no number", () => {
    const balance = absenceBalance({ ...base, policy: { ...policy, daysPerYearHalves: null } });
    expect(balance).toEqual({
      typeKey: "vacation",
      year: 2026,
      set: false,
      entitlementHalves: null,
      carryHalves: null,
      approvedHalves: 6,
      requestedHalves: 4,
      remainingHalves: null,
      afterRequestedHalves: null,
    });
    expect(HrBalance.parse(balance)).toEqual(balance);
  });

  it("parses strictly", () => {
    const balance = absenceBalance({ ...base, policy });
    expect(HrBalance.parse(balance)).toEqual(balance);
    expect(() => HrBalance.parse({ ...balance, extra: 1 })).toThrow();
    expect(() => HrBalance.parse({ ...balance, set: false })).toThrow();
  });
});

describe("formatHalves", () => {
  it("speaks in days", () => {
    expect(formatHalves(7)).toBe("3.5 days");
    expect(formatHalves(1)).toBe("half a day");
    expect(formatHalves(2)).toBe("1 day");
    expect(formatHalves(6)).toBe("3 days");
    expect(formatHalves(5)).toBe("2.5 days");
    expect(formatHalves(0)).toBe("0 days");
    expect(formatHalves(-3)).toBe("-1.5 days");
  });
});

describe("absence types and policies (PD-12, PD-13)", () => {
  it("has four frozen built-ins with vacation paid per terms", () => {
    expect(HR_BUILTIN_ABSENCE_TYPES.map((t) => [t.key, t.label, t.paid])).toEqual([
      ["vacation", "Vacation", "terms"],
      ["sick", "Sick leave", true],
      ["personal", "Personal", true],
      ["unpaid", "Unpaid leave", false],
    ]);
    expect(Object.isFrozen(HR_BUILTIN_ABSENCE_TYPES)).toBe(true);
    expect(Object.isFrozen(HR_BUILTIN_ABSENCE_TYPES[0])).toBe(true);
  });

  it("refuses a custom type that reuses a built-in key or a bad key", () => {
    expect(HrAbsenceTypeCreate.parse({ key: "parental", label: "Parental leave", paid: true })).toEqual({
      key: "parental",
      label: "Parental leave",
      paid: true,
    });
    expect(() => HrAbsenceTypeCreate.parse({ key: "sick", label: "Sick", paid: true })).toThrow();
    expect(() => HrAbsenceTypeCreate.parse({ key: "Parental", label: "Parental", paid: true })).toThrow();
    expect(() => HrAbsenceTypeCreate.parse({ key: "parental", label: "x".repeat(41), paid: true })).toThrow();
    expect(() => HrAbsenceTypePatch.parse({})).toThrow();
    expect(HrAbsenceTypePatch.parse({ archived: true })).toEqual({ archived: true });
  });

  it("parses a policy and a policy put with defaults", () => {
    const put = HrAbsencePolicyPut.parse({ typeKey: "vacation", daysPerYearHalves: 44 });
    expect(put).toEqual({
      typeKey: "vacation",
      groupId: null,
      daysPerYearHalves: 44,
      accrual: "upfront",
      carryOverCapHalves: null,
      yearStartMonth: 1,
      reducesMonthly: true,
    });
    expect(() => HrAbsencePolicyPut.parse({ typeKey: "vacation", daysPerYearHalves: 731 })).toThrow();
    expect(() =>
      HrAbsencePolicyPut.parse({ typeKey: "vacation", daysPerYearHalves: 1, yearStartMonth: 13 }),
    ).toThrow();
    const policy = { ...put, id: uuid(1) };
    expect(HrAbsencePolicy.parse(policy)).toEqual(policy);
  });
});

describe("HrAbsenceCreate (D-28)", () => {
  const ok = { typeKey: "vacation", from: "2026-03-02", to: "2026-03-06" };

  it("fills the half flags and the note", () => {
    expect(HrAbsenceCreate.parse(ok)).toEqual({ ...ok, halfStart: false, halfEnd: false, note: "" });
  });

  it("refuses to before from, a 367-day span, both halves on one day, a bad type key and a long note", () => {
    expect(() => HrAbsenceCreate.parse({ ...ok, to: "2026-03-01" })).toThrow();
    expect(() => HrAbsenceCreate.parse({ ...ok, from: "2026-01-01", to: "2027-01-02" })).toThrow();
    expect(HrAbsenceCreate.parse({ ...ok, from: "2026-01-01", to: "2027-01-01" }).to).toBe("2027-01-01");
    expect(() =>
      HrAbsenceCreate.parse({ ...ok, to: "2026-03-02", from: "2026-03-02", halfStart: true, halfEnd: true }),
    ).toThrow();
    expect(HrAbsenceCreate.parse({ ...ok, halfStart: true, halfEnd: true }).halfEnd).toBe(true);
    expect(() => HrAbsenceCreate.parse({ ...ok, typeKey: "Vacation" })).toThrow();
    expect(() => HrAbsenceCreate.parse({ ...ok, note: "x".repeat(301) })).toThrow();
    expect(() => HrAbsenceCreate.parse({ ...ok, extra: true })).toThrow();
  });
});

describe("absence record and preview DTOs", () => {
  const absence = {
    id: uuid(1),
    personId: uuid(2),
    typeKey: "vacation",
    from: "2026-03-02",
    to: "2026-03-06",
    halfStart: false,
    halfEnd: true,
    note: "",
    status: "requested",
    via: "panel",
    tainted: false,
    requestedBy: { userId: uuid(3), agentId: null, label: "Member" },
    decidedBy: null,
    decidedAt: null,
    workingHalves: 9,
    approvalId: null,
    createdAt: "2026-02-20T10:00:00.000Z",
  };

  it("round-trips an absence and refuses unknown keys or statuses", () => {
    expect(HrAbsence.parse(absence)).toEqual(absence);
    expect(() => HrAbsence.parse({ ...absence, status: "pending" })).toThrow();
    expect(() => HrAbsence.parse({ ...absence, extra: 1 })).toThrow();
  });

  it("round-trips a preview", () => {
    const preview = {
      workingHalves: 9,
      balance: null,
      after: null,
      overlaps: [
        { absenceId: uuid(4), typeKey: "sick", from: "2026-03-05", to: "2026-03-05", status: "approved" },
      ],
    };
    expect(HrAbsencePreview.parse(preview)).toEqual(preview);
  });
});

describe("balance years (PD-14)", () => {
  it("labels a balance year by the year it starts in", () => {
    expect(balanceYearOf("2027-03-15", 4)).toBe(2026);
    expect(balanceYearOf("2027-04-01", 4)).toBe(2027);
    expect(balanceYearOf("2027-03-15", 1)).toBe(2027);
    expect(balanceYearOf("2027-12-31", 1)).toBe(2027);
  });

  it("bounds a balance year", () => {
    expect(balanceYearBounds(2026, 4)).toEqual({ first: "2026-04-01", last: "2027-03-31" });
    expect(balanceYearBounds(2026, 1)).toEqual({ first: "2026-01-01", last: "2026-12-31" });
    expect(balanceYearBounds(2027, 3)).toEqual({ first: "2027-03-01", last: "2028-02-29" });
  });
});

describe("entitlementHalves (PD-14)", () => {
  const always = { startDate: null, endDate: null };
  const base = {
    daysPerYearHalves: 44,
    yearStartMonth: 1,
    year: 2026,
    asOf: "2026-04-15",
    employment: always,
  };

  it("accrues monthly per completed month and grants upfront at once", () => {
    expect(entitlementHalves({ ...base, accrual: "monthly" })).toBe(Math.floor((44 * 3) / 12));
    expect(entitlementHalves({ ...base, accrual: "monthly", asOf: "2026-03-31" })).toBe(
      Math.floor((44 * 3) / 12),
    );
    expect(entitlementHalves({ ...base, accrual: "monthly", asOf: "2025-12-31" })).toBe(0);
    expect(entitlementHalves({ ...base, accrual: "monthly", asOf: "2027-06-01" })).toBe(44);
    expect(entitlementHalves({ ...base, accrual: "upfront" })).toBe(44);
  });

  it("counts months from the balance year's start month", () => {
    const april = { ...base, yearStartMonth: 4, accrual: "monthly" as const };
    expect(entitlementHalves({ ...april, asOf: "2026-07-15" })).toBe(Math.floor((44 * 3) / 12));
  });

  it("prorates joiners and leavers by months employed (a month counts when employed at least half of it)", () => {
    const upfront = { ...base, accrual: "upfront" as const };
    expect(entitlementHalves({ ...upfront, employment: { startDate: "2026-07-01", endDate: null } })).toBe(
      22,
    );
    expect(entitlementHalves({ ...upfront, employment: { startDate: "2026-07-02", endDate: null } })).toBe(
      22,
    );
    expect(entitlementHalves({ ...upfront, employment: { startDate: "2026-07-17", endDate: null } })).toBe(
      Math.floor((44 * 5) / 12),
    );
    expect(entitlementHalves({ ...upfront, employment: { startDate: null, endDate: "2026-09-30" } })).toBe(
      33,
    );
    expect(entitlementHalves({ ...upfront, employment: { startDate: null, endDate: "2025-12-31" } })).toBe(0);
    expect(entitlementHalves({ ...upfront, employment: { startDate: "2027-01-01", endDate: null } })).toBe(0);
    const monthly = { ...base, accrual: "monthly" as const, asOf: "2026-06-15" };
    expect(entitlementHalves({ ...monthly, employment: { startDate: "2026-03-01", endDate: null } })).toBe(
      11,
    );
  });
});

describe("absenceBalance: monthly, joiners and carry-over (PD-14)", () => {
  const policy = {
    daysPerYearHalves: 44,
    accrual: "upfront" as const,
    carryOverCapHalves: 10,
    yearStartMonth: 1,
  };
  const noCap = { ...policy, carryOverCapHalves: null };
  const base = {
    typeKey: "vacation",
    year: 2026,
    asOf: "2026-04-15",
    employment: { startDate: "2020-01-01", endDate: null },
    previousApprovedHalves: 44,
    approvedHalves: 0,
    requestedHalves: 0,
  };
  const carry = (b: HrBalance) => (b.set ? b.carryHalves : null);

  it("caps the carry, carries the whole unused part without a cap and nothing when overdrawn", () => {
    expect(carry(absenceBalance({ ...base, policy, previousApprovedHalves: 10 }))).toBe(10);
    expect(carry(absenceBalance({ ...base, policy: noCap, previousApprovedHalves: 10 }))).toBe(34);
    expect(carry(absenceBalance({ ...base, policy, previousApprovedHalves: 60 }))).toBe(0);
  });

  it("never chains carry two years back: the previous year's own carry is not carried again", () => {
    // 2025 had 44 plus whatever 2024 carried; 50 taken in 2025 leaves nothing of 2025's own entitlement.
    expect(carry(absenceBalance({ ...base, policy: noCap, previousApprovedHalves: 50 }))).toBe(0);
  });

  it("uses the monthly accrual as of the date and keeps requests apart", () => {
    const balance = absenceBalance({
      ...base,
      policy: { ...policy, accrual: "monthly" },
      approvedHalves: 4,
      requestedHalves: 2,
    });
    expect(balance).toMatchObject({
      set: true,
      entitlementHalves: 11,
      carryHalves: 0,
      remainingHalves: 7,
      afterRequestedHalves: 5,
    });
  });

  it("prorates a joiner's year and carries their prorated first year", () => {
    const joiner = {
      ...base,
      employment: { startDate: "2026-07-01", endDate: null },
      previousApprovedHalves: 0,
    };
    expect(absenceBalance({ ...joiner, policy })).toMatchObject({ entitlementHalves: 22, carryHalves: 0 });
    const next = absenceBalance({ ...joiner, policy: noCap, year: 2027, asOf: "2027-02-01" });
    expect(next).toMatchObject({ entitlementHalves: 44, carryHalves: 22, remainingHalves: 66 });
  });
});

describe("absence views", () => {
  const absence = {
    id: uuid(1),
    personId: uuid(2),
    typeKey: "vacation",
    from: "2026-03-02",
    to: "2026-03-06",
    halfStart: false,
    halfEnd: false,
    note: "",
    status: "approved",
    via: "manager",
    tainted: false,
    requestedBy: { userId: uuid(3), agentId: null, label: "Manager" },
    decidedBy: { userId: uuid(3), label: "Manager" },
    decidedAt: "2026-02-20T10:00:00.000Z",
    workingHalves: 10,
    approvalId: null,
    createdAt: "2026-02-20T10:00:00.000Z",
  };
  const balance = absenceBalance({
    typeKey: "vacation",
    year: 2026,
    asOf: "2026-02-20",
    policy: { daysPerYearHalves: 44, accrual: "upfront", carryOverCapHalves: null, yearStartMonth: 1 },
    employment: { startDate: null, endDate: null },
    approvedHalves: 10,
    requestedHalves: 0,
    previousApprovedHalves: 44,
  });

  it("round-trips My time off", () => {
    const mine = {
      year: 2026,
      types: [{ key: "vacation", label: "Vacation", paid: "terms", builtIn: true, archivedAt: null }],
      balances: [balance],
      absences: [absence],
    };
    expect(HrMyAbsences.parse(mine)).toEqual(mine);
    expect(() => HrMyAbsences.parse({ ...mine, balances: Array(13).fill(balance) })).toThrow();
  });

  it("round-trips a list item with its balance after and team overlap", () => {
    const item = {
      ...absence,
      status: "requested",
      displayName: "Member One",
      balanceAfter: balance,
      teamOverlap: [
        {
          personId: uuid(5),
          displayName: "Member Two",
          from: "2026-03-04",
          to: "2026-03-04",
          status: "approved",
        },
      ],
    };
    expect(HrAbsenceListItem.parse(item)).toEqual(item);
    expect(() => HrAbsenceListItem.parse({ ...item, extra: 1 })).toThrow();
  });

  it("round-trips a team calendar month", () => {
    const calendar = {
      month: "2026-03",
      days: Array.from({ length: 31 }, (_, i) => `2026-03-${String(i + 1).padStart(2, "0")}`),
      people: [
        {
          personId: uuid(2),
          displayName: "Member One",
          calendarId: uuid(9),
          entries: [
            {
              absenceId: uuid(1),
              typeKey: "vacation",
              from: "2026-03-02",
              to: "2026-03-06",
              halfStart: false,
              halfEnd: false,
              status: "approved",
            },
          ],
        },
      ],
      holidays: [{ calendarId: uuid(9), date: "2026-03-19", name: "Local holiday" }],
    };
    expect(HrAbsenceCalendar.parse(calendar)).toEqual(calendar);
    expect(() => HrAbsenceCalendar.parse({ ...calendar, month: "2026-13" })).toThrow();
  });
});
