// The onboarding window's runtime line (07.18.1, D-12, D-13). Pure.
//
// A local copy of the contracts rule `runtimeAccountState` (packages/contracts/src/account-pool.ts), restricted to what
// onboarding shows, and of its sentences: the desktop package does not depend on `@ocw/contracts`. The test pins the
// sentences to the contracts constants byte for byte.

import type { DesktopAccountSource, RuntimeInfo } from "./ipc";

/** A runtime the org account pool serves on this device. */
export const ORG_ACCOUNT_POOL_TEXT = "Org account pool";
/** The pool could serve this runtime, but this app is too old for the model proxy. */
export const UPDATE_FOR_POOL_TEXT = "Update OCW on this device to use the account pool";
/** No pool account is ready and the device's own login is not a fallback. */
export const NO_POOL_ACCOUNT_TEXT = "No pool account is ready";

export interface OnboardingRuntimeLine {
  tone: "ok" | "warn" | "off";
  text: string;
}

/**
 * Not installed wins; then the server's answer (pool, update needed, no account ready); without one (an older daemon or
 * API), the device's own login decides as before 07.18.1.
 */
export function onboardingRuntimeState(
  r: Pick<RuntimeInfo, "installed" | "loggedIn" | "version"> | undefined,
  source: DesktopAccountSource | undefined,
): OnboardingRuntimeLine {
  if (!r) return { tone: "off", text: "Checking…" };
  if (!r.installed) return { tone: "off", text: "Not installed" };
  switch (source?.source) {
    case "pool":
      return {
        tone: "ok",
        text: r.version ? `${ORG_ACCOUNT_POOL_TEXT} · v${r.version}` : ORG_ACCOUNT_POOL_TEXT,
      };
    case "update_needed":
      return { tone: "warn", text: UPDATE_FOR_POOL_TEXT };
    case "none":
      return { tone: "warn", text: NO_POOL_ACCOUNT_TEXT };
    default:
      if (!r.loggedIn) return { tone: "warn", text: "Installed · sign in required" };
      return { tone: "ok", text: r.version ? `Ready · v${r.version}` : "Ready" };
  }
}
