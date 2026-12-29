import type { AuthzDenial, ControlDenialReason } from "@ocw/contracts";
import { AuthzDeniedError } from "../organization";

export const RUNTIME_LABEL = { "claude-code": "Claude Code", codex: "Codex" } as const;

// ---------------------------------------------------------------- settings denials (P-08)

/** P-08: the resolver layer a settings denial belongs to. */
const DENIAL_LAYER: Record<ControlDenialReason, AuthzDenial["layer"]> = {
  org_policy: "org",
  device_opt_in: "device",
  device_grant: "device",
  denied_for_you: "user",
  runtime: "resource",
  not_in_catalog: "resource",
  not_confirmed: "resource",
  bot_profile: "agent",
};

const DENIAL_MESSAGE: Record<ControlDenialReason, string> = {
  org_policy: "Your organization's Work Zone policy does not allow this",
  device_opt_in: "Full access is turned off on this device",
  device_grant: "This is above what you may use on this device",
  denied_for_you: "You are not allowed to use this on this device",
  runtime: "The runtime on this device does not offer this",
  not_in_catalog: "The runtime on this device did not report this option",
  not_confirmed: "This option is not available yet",
  bot_profile: "Above this bot's Work Zone profile",
};

const FIELD_LABEL: Record<string, string> = {
  model: "Model",
  effort: "Reasoning",
  contextWindow: "Context window",
  fastMode: "Fast mode",
  permissionMode: "Permission mode",
};

/** A refused settings change (P-08): 403 with the layer and reason; audited as `authz.denied` by the handler. */
export function settingsDenied(field: string, reason: ControlDenialReason): AuthzDeniedError {
  return new AuthzDeniedError(
    { permission: "work_session.configure", layer: DENIAL_LAYER[reason], reason },
    { message: `${FIELD_LABEL[field] ?? field}: ${DENIAL_MESSAGE[reason]}` },
  );
}
