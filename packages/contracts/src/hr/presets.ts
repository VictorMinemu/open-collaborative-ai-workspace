import type { HrGroupCreate, HrLadderLevel, HrPayRouteCreate, HrSettings } from "./schemas";

/**
 * Phase 07.19 (D-04, D-08, D-32): preset A is configuration only — group and ladder level names, time policies, route
 * shapes, days, the FX source and the 0.5 % commission. Amounts, people, payers and intermediaries are entered by HR
 * managers or proposed by the HR agent and confirmed; never a real name or amount in the repository. The types below
 * pick only configuration fields, so an amount or a member id cannot be added here without a type error, and the
 * preset test walks the object and refuses them.
 */

type PresetRoute = Pick<
  HrPayRouteCreate,
  | "name"
  | "kind"
  | "payCurrency"
  | "fundingCurrency"
  | "fxSource"
  | "commissionPercent"
  | "commissionFixedMinor"
  | "payByDay"
>;

type PresetSettings = Pick<
  HrSettings,
  "timeZone" | "calcDay" | "calcTime" | "chaseDay" | "chaseTime" | "fxDeviationPercent"
>;

type PresetGroup<RouteKey extends string> = Pick<HrGroupCreate, "name" | "timePolicy" | "currency"> & {
  ladder: readonly HrLadderLevel[];
  /** The route new members of the group default to, by preset key (ids exist only once the preset is applied). */
  defaultRoute: RouteKey;
};

/**
 * 07.20 (D-30, D-41, PD-13, PD-17, PD-30): the time part of a preset. Configuration only: labels, the morning check
 * time, one calendar name per preset group and the shape of the vacation policy. D-41: allowances are never committed;
 * an unset policy reads Not set and the agent asks the managers. No holiday date is ever part of a preset either.
 */
type PresetTime<GroupName extends string> = Required<Pick<HrSettings, "timeCheckTime">> & {
  breakTypes: readonly string[];
  /** One empty calendar per preset group, named here; matched to the group by its name when applied. */
  calendars: readonly { group: GroupName; name: string }[];
  /** Seeded once for the organization (no group) and once per preset group, with no allowance or carry-over cap. */
  vacationPolicy: { typeKey: "vacation"; accrual: "upfront" | "monthly"; yearStartMonth: number };
};

type HrPreset<RouteKey extends string, GroupName extends string> = {
  settings: PresetSettings;
  routes: Record<RouteKey, PresetRoute>;
  groups: readonly (PresetGroup<RouteKey> & { name: GroupName })[];
  time: PresetTime<GroupName>;
};

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

/** Preset A (spec §12): compute on day 24 at 09:00 Europe/Madrid, pay by day 28, chase on day 29. */
export const HR_PRESET_A = deepFreeze({
  settings: {
    timeZone: "Europe/Madrid",
    calcDay: 24,
    calcTime: "09:00",
    chaseDay: 29,
    chaseTime: "09:00",
    fxDeviationPercent: "5",
  },
  routes: {
    /** One aggregate EUR funding to the provider's contact, who pays each person in USD (D-05, D-07, D-08). */
    provider: {
      name: "Provider",
      kind: "via_intermediary",
      payCurrency: "USD",
      fundingCurrency: "EUR",
      fxSource: "airwallex",
      commissionPercent: "0.5",
      commissionFixedMinor: 0,
      payByDay: 28,
    },
    /** The payer pays each person in EUR. */
    spainDirect: {
      name: "Spain direct",
      kind: "direct",
      payCurrency: "EUR",
      fundingCurrency: null,
      fxSource: null,
      commissionPercent: "0",
      commissionFixedMinor: 0,
      payByDay: 28,
    },
  },
  groups: [
    /** Fixed monthly USD; clock data never changes pay (D-04). Only the top ladder step needs approval (D-32). */
    {
      name: "LatAm",
      timePolicy: "monitor",
      currency: "USD",
      ladder: [
        { name: "Trial", requiresApproval: false },
        { name: "Apprentice", requiresApproval: false },
        { name: "Worker", requiresApproval: false },
        { name: "Expert", requiresApproval: true },
      ],
      defaultRoute: "provider",
    },
    /** Daily EUR; a missed working day is deducted (D-04). */
    { name: "Spain", timePolicy: "deduct", currency: "EUR", ladder: [], defaultRoute: "spainDirect" },
  ],
  /**
   * 07.20 (D-30): break types, the morning check, empty calendars and the vacation policy slots. D-41: allowances are
   * never committed; an unset policy reads Not set and the agent asks the managers.
   */
  time: {
    timeCheckTime: "09:00",
    breakTypes: ["Break", "Meal", "Personal"],
    calendars: [
      { group: "LatAm", name: "LatAm" },
      { group: "Spain", name: "Spain" },
    ],
    vacationPolicy: { typeKey: "vacation", accrual: "upfront", yearStartMonth: 1 },
  },
} satisfies HrPreset<"provider" | "spainDirect", "LatAm" | "Spain">);
export type HrPresetA = typeof HR_PRESET_A;
