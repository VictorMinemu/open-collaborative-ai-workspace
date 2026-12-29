// The onboarding window's runtime line (07.18.1, D-12, D-13). Pure.
//
// A local copy of the contracts rule `runtimeAccountState` (packages/contracts/src/account-pool.ts), restricted to what
// onboarding shows, and of its sentences: the desktop package does not depend on `@ocw/contracts`. The test pins the
// sentences to the contracts constants byte for byte.

import type { DesktopAccountSource, DesktopStatus, RuntimeInfo } from "./ipc";

const recoveryLabels = {
  locked: "Unlock secure storage, then retry.",
  unavailable: "Secure storage is unavailable. Check your account and retry.",
  weak: "Enable a protected system keyring and retry.",
  corrupt: "Saved device settings could not be verified. Restore the original profile.",
  revoked: "This computer was removed from the workspace. Pair it again.",
  lost: "The device key is missing. Request replacement in Settings.",
  pending: "Resume the unfinished pairing request.",
  recovery: "Resume verification of the saved pairing request.",
} as const;
export type DesktopStorageState = keyof typeof recoveryLabels | "signed" | "unpaired" | "legacy";

/**
 * Only a clear, readable store permits a new enrollment or an unpaired launch. ADR-0104 transition mode (v0.7.0): a
 * store that still holds a v0.6.8 token starts the runtime with it; "Upgrade this device…" stays offered, not forced.
 */
export function protectedRuntimeState(state: DesktopStorageState) {
  if (state === "signed" || state === "unpaired" || state === "legacy")
    return { start: true, pair: state === "unpaired", label: null };
  return { start: false, pair: false, label: recoveryLabels[state] };
}

/** Both native menus use the protected profile. A failed connection alone
 * cannot distinguish temporary rejection from revocation while offline. */
export function pairingMenuItems(
  storage: DesktopStorageState,
  state: DesktopStatus["state"],
  actions: { onboard: () => void; unpair: () => void; retry: () => void },
  /** The workspace no longer accepts this computer (`DesktopStatus.pairAgain`). */
  pairAgain = false,
) {
  if (storage === "revoked" || (storage === "signed" && pairAgain))
    return [
      { label: "Pair this computer again…", click: actions.onboard },
      { label: "Unpair this computer…", click: actions.unpair },
    ];
  switch (storage) {
    case "legacy":
      return [{ label: "Upgrade this device…", click: actions.onboard }];
    case "unpaired":
      return state === "needs_pairing" ? [{ label: "Pair this computer…", click: actions.onboard }] : [];
    case "recovery":
    case "pending":
    case "lost":
      return [{ label: "Resume pairing…", click: actions.onboard }];
    case "signed":
      return [{ label: "Unpair this computer…", click: actions.unpair }];
    default:
      return [{ label: "Retry secure storage", click: actions.retry }];
  }
}

/** One set of fixed lifecycle messages for the tray, onboarding and workspace.
 * No error details, installation identifiers or filesystem locations cross IPC. */
export function lifecycleLabel(daemon: DesktopStatus["daemon"]): string | null {
  switch (daemon) {
    case "locked":
      return recoveryLabels.locked;
    case "external":
      return "External runtime detected";
    case "unavailable":
      return "Runtime unavailable";
    case "restarting":
      return "Restarting runtime…";
    case "stopped":
      return "Runtime stopped";
    default:
      return null;
  }
}

/** A runtime the org account pool serves on this device. */
export const ORG_ACCOUNT_POOL_TEXT = "Org account pool";
/** The pool could serve this runtime, but this app is too old for the model proxy. */
export const UPDATE_FOR_POOL_TEXT = "Update Tandem on this device to use the account pool";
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
  r: Pick<RuntimeInfo, "installed" | "loggedIn" | "version" | "unavailable"> | undefined,
  source: DesktopAccountSource | undefined,
  /** ADR-0134: what the device is doing about a missing runtime (`missingRuntimeText`). */
  missing = "Not installed",
): OnboardingRuntimeLine {
  if (!r) return { tone: "off", text: "Checking…" };
  if (!r.installed) return { tone: missing === "Not installed" ? "off" : "warn", text: missing };
  if (r.unavailable) return { tone: "warn", text: "Codex sandbox unavailable" };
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
