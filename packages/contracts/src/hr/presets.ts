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

type HrPreset<RouteKey extends string> = {
  settings: PresetSettings;
  routes: Record<RouteKey, PresetRoute>;
  groups: readonly PresetGroup<RouteKey>[];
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
} satisfies HrPreset<"provider" | "spainDirect">);
export type HrPresetA = typeof HR_PRESET_A;
