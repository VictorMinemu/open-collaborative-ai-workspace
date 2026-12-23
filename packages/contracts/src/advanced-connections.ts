import { z } from "zod";
import { IsoDateTime } from "./common";
import { ConnectorAccountLabel } from "./connectors";

export const ConnectionProviderId = z.literal("composio");
export type ConnectionProviderId = z.infer<typeof ConnectionProviderId>;
export const ComposioToolkitSlug = z.string().regex(/^[a-z0-9_]{1,64}$/);
export type ComposioToolkitSlug = z.infer<typeof ComposioToolkitSlug>;
export const AdvancedProviderState = z.enum(["unavailable", "off", "on", "needs_key"]);
export type AdvancedProviderState = z.infer<typeof AdvancedProviderState>;
export const AdvancedKeySaveRequest = z.strictObject({
  value: z
    .string()
    .trim()
    .min(8)
    .max(512)
    .regex(/^[!-~]+$/),
});
export type AdvancedKeySaveRequest = z.infer<typeof AdvancedKeySaveRequest>;
export const AdvancedKeySaveResponse = z.strictObject({ state: z.literal("on") });
export type AdvancedKeySaveResponse = z.infer<typeof AdvancedKeySaveResponse>;
export const AdvancedSignInRequest = z.strictObject({ label: ConnectorAccountLabel.optional() });
export type AdvancedSignInRequest = z.infer<typeof AdvancedSignInRequest>;
export const AdvancedSignInResponse = z.strictObject({ authorizeUrl: z.string().url() });
export type AdvancedSignInResponse = z.infer<typeof AdvancedSignInResponse>;
export const ADVANCED_KEY_REFUSAL_CODES = [
  "key_rejected",
  "provider_unavailable",
  "provider_unreachable",
] as const;
export const ADVANCED_LIMITS = Object.freeze({
  waiterTtlDays: 14,
  perMemberWaiting: 5,
  servicesShown: 3,
  namesShown: 2,
});
export const AdvancedRequestStatus = z.enum(["open", "closed"]);
export const AdvancedWaiterStatus = z.enum(["waiting", "released", "cancelled", "expired"]);
export const AdvancedStatusView = z.strictObject({
  state: AdvancedProviderState,
  since: IsoDateTime.optional(),
  waitingCount: z.number().int().nonnegative(),
  services: z.array(z.string().min(1).max(128)).max(ADVANCED_LIMITS.servicesShown),
});
export type AdvancedStatusView = z.infer<typeof AdvancedStatusView>;
export const ADVANCED_CALL_REFUSALS = Object.freeze({
  advanced_off: "Advanced connections are off. Ask an admin to turn them on.",
  advanced_needs_key: "An admin needs to update the key for advanced connections.",
  advanced_plan_limit: "Your company has reached its advanced connections plan limit.",
  advanced_busy: "Advanced connections are busy. Try again later.",
  advanced_unreachable: "Advanced connections are unavailable right now. Try again later.",
});
