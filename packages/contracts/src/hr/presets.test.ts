import { describe, expect, it } from "vitest";
import { HR_PRESET_A } from "./presets";
import { HrGroupCreate, HrPayRouteCreate, HrSettingsPatch } from "./schemas";

const PAYER = "0197a1b2-0000-7000-8000-00000000000a";
const INTERMEDIARY = "0197a1b2-0000-7000-8000-00000000000b";
const ROUTE_ID = "0197a1b2-0000-7000-8000-00000000000c";
const FORBIDDEN_KEYS = [
  "amountMinor",
  "deltaMinor",
  "userId",
  "payerUserId",
  "intermediaryUserId",
  "personId",
];

function keysOf(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) {
    for (const item of value) keysOf(item, out);
  } else if (value !== null && typeof value === "object") {
    for (const [key, inner] of Object.entries(value)) {
      out.push(key);
      keysOf(inner, out);
    }
  }
  return out;
}

describe("HR_PRESET_A", () => {
  it("sets the calendar of preset A", () => {
    expect(HR_PRESET_A.settings).toEqual({
      timeZone: "Europe/Madrid",
      calcDay: 24,
      calcTime: "09:00",
      chaseDay: 29,
      chaseTime: "09:00",
      fxDeviationPercent: "5",
    });
    expect(HrSettingsPatch.safeParse(HR_PRESET_A.settings).success).toBe(true);
  });

  it("defines the LatAm and Spain groups, each naming its default route by preset key", () => {
    const [latam, spain] = HR_PRESET_A.groups;
    expect(HR_PRESET_A.groups).toHaveLength(2);
    expect(latam).toMatchObject({
      name: "LatAm",
      timePolicy: "monitor",
      currency: "USD",
      defaultRoute: "provider",
    });
    expect(latam?.ladder.map((l) => l.name)).toEqual(["Trial", "Apprentice", "Worker", "Expert"]);
    expect(latam?.ladder.filter((l) => l.requiresApproval).map((l) => l.name)).toEqual(["Expert"]);
    expect(spain).toMatchObject({
      name: "Spain",
      timePolicy: "deduct",
      currency: "EUR",
      defaultRoute: "spainDirect",
    });
    expect(spain?.ladder).toEqual([]);
    for (const group of HR_PRESET_A.groups) {
      expect(Object.keys(HR_PRESET_A.routes)).toContain(group.defaultRoute);
      const { defaultRoute: _key, ...rest } = group;
      expect(HrGroupCreate.safeParse({ ...rest, defaultRouteId: ROUTE_ID }).success).toBe(true);
    }
  });

  it("defines the Provider and Spain direct routes without payer or intermediary", () => {
    expect(HR_PRESET_A.routes.provider).toMatchObject({
      name: "Provider",
      kind: "via_intermediary",
      payCurrency: "USD",
      fundingCurrency: "EUR",
      fxSource: "airwallex",
      commissionPercent: "0.5",
      payByDay: 28,
    });
    expect(HR_PRESET_A.routes.spainDirect).toMatchObject({
      name: "Spain direct",
      kind: "direct",
      payCurrency: "EUR",
      payByDay: 28,
    });
  });

  it("every route parses with HrPayRouteCreate once ids are added", () => {
    for (const route of Object.values(HR_PRESET_A.routes)) {
      const ids =
        route.kind === "via_intermediary"
          ? { payerUserId: PAYER, intermediaryUserId: INTERMEDIARY }
          : { payerUserId: PAYER };
      expect(HrPayRouteCreate.safeParse({ ...route, ...ids }).success).toBe(true);
    }
  });

  it("is configuration only: no amount, person or member id anywhere (D-32)", () => {
    const keys = keysOf(HR_PRESET_A);
    expect(keys.length).toBeGreaterThan(10);
    for (const forbidden of FORBIDDEN_KEYS) expect(keys).not.toContain(forbidden);
    expect(keys.some((key) => /UserId$|Minor$/.test(key) && key !== "commissionFixedMinor")).toBe(false);
    expect(HR_PRESET_A.routes.provider.commissionFixedMinor).toBe(0);
  });

  it("is frozen all the way down", () => {
    expect(Object.isFrozen(HR_PRESET_A)).toBe(true);
    expect(Object.isFrozen(HR_PRESET_A.routes.provider)).toBe(true);
    expect(Object.isFrozen(HR_PRESET_A.groups[0]?.ladder)).toBe(true);
    expect(Object.isFrozen(HR_PRESET_A.time.calendars[0])).toBe(true);
  });
});

describe("HR_PRESET_A.time (07.20 D-30, D-41, PD-13, PD-17, PD-30)", () => {
  it("sets the break types, the morning check, one calendar per group and a vacation policy shape", () => {
    expect(HR_PRESET_A.time).toEqual({
      timeCheckTime: "09:00",
      breakTypes: ["Break", "Meal", "Personal"],
      calendars: [
        { group: "LatAm", name: "LatAm" },
        { group: "Spain", name: "Spain" },
      ],
      vacationPolicy: { typeKey: "vacation", accrual: "upfront", yearStartMonth: 1 },
    });
    const { timeCheckTime, breakTypes } = HR_PRESET_A.time;
    expect(HrSettingsPatch.safeParse({ timeCheckTime, breakTypes: [...breakTypes] }).success).toBe(true);
  });

  it("names a calendar for every preset group and only for them", () => {
    expect(HR_PRESET_A.time.calendars.map((c) => c.group)).toEqual(HR_PRESET_A.groups.map((g) => g.name));
  });

  it("commits no allowance, carry-over or date (D-41: managers set the numbers, the agent asks)", () => {
    const keys = keysOf(HR_PRESET_A.time);
    for (const forbidden of [...FORBIDDEN_KEYS, "daysPerYearHalves", "carryOverCapHalves", "date", "dates"]) {
      expect(keys).not.toContain(forbidden);
    }
    const values: unknown[] = [];
    const walk = (v: unknown) => {
      if (Array.isArray(v)) for (const item of v) walk(item);
      else if (v !== null && typeof v === "object") for (const inner of Object.values(v)) walk(inner);
      else values.push(v);
    };
    walk(HR_PRESET_A);
    expect(values.some((v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v))).toBe(false);
  });
});
