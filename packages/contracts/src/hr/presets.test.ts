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
  });
});
