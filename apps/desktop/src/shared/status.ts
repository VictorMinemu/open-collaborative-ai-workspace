// Folds supervisor state + the daemon's own status into the one status the tray and the web
// app show. Pure.

import type { DaemonStatusPayload, DesktopStatus } from "./ipc";
import { lifecycleLabel } from "./runtime-state";
import { missingRuntimeText } from "./runtime-updates";

export type DaemonProcessState = DesktopStatus["daemon"];

export interface StatusInputs {
  paused: boolean;
  /** Pairing comes from this protected installation only. */
  paired: boolean;
  daemon: DaemonProcessState;
  /** Only a current authenticated report may provide a connected badge. */
  report: DaemonStatusPayload | null;
  /** This installation's paired device, so the workspace can tell which computer is this one. */
  deviceId?: string | null;
  /** The Full access opt-in the main process last read from runtime.json (used while the daemon is unreachable). */
  localFullAccess?: boolean;
}

const LABELS: Record<DesktopStatus["state"], string> = {
  online: "Runtime online",
  connecting: "Connecting to server…",
  offline: "Runtime offline",
  needs_pairing: "Needs pairing",
  paused: "Runtime paused",
};

/** The server never says why it refuses a device, so this does not claim more than it knows. */
const PAIR_AGAIN = "The workspace does not recognize this computer";

/** Only what differs from a plain "Not installed", so the status stays as it was on every other device. */
function missingRuntimes(report: StatusInputs["report"]): Record<string, string> | null {
  const entries = (report?.runtimeUpdates?.runtimes ?? [])
    .filter((r) => !r.installedVersion)
    .map((r) => [r.runtime, missingRuntimeText(r)] as const)
    .filter(([, text]) => text !== "Not installed");
  return entries.length > 0 ? Object.fromEntries(entries) : null;
}

export function deriveStatus(input: StatusInputs): DesktopStatus {
  const report = !input.paused && input.daemon === "running" ? input.report : null;
  const paired = input.paired || report?.paired === true;
  const daemon =
    input.daemon === "running" && !report && paired && !input.paused ? "unavailable" : input.daemon;
  const blocked = input.paused ? null : lifecycleLabel(daemon);
  const missing = missingRuntimes(report);
  const pairAgain = !blocked && paired && !!report?.refused && !report.connected;
  let state: DesktopStatus["state"];
  if (input.paused) state = "paused";
  else if (blocked) state = "offline";
  else if (!paired || pairAgain) state = "needs_pairing";
  else if (report?.connected && report.paired) state = "online";
  else state = "connecting";
  return {
    state,
    label: blocked ?? (pairAgain ? PAIR_AGAIN : LABELS[state]),
    paired,
    daemon,
    deviceName: report?.deviceName ?? null,
    projects: report?.projects ?? 0,
    activeSessions: report?.sessions?.length ?? 0,
    runtimes: report?.runtimes ?? [],
    fullAccessOptIn: report?.fullAccessOptIn ?? input.localFullAccess ?? false,
    ...(report?.accountSources ? { accountSources: report.accountSources } : {}),
    ...(missing ? { missingRuntimes: missing } : {}),
    ...(paired && input.deviceId ? { deviceId: input.deviceId } : {}),
    ...(pairAgain ? { pairAgain: true as const } : {}),
  };
}

export function sameStatus(a: DesktopStatus | null, b: DesktopStatus): boolean {
  return a !== null && JSON.stringify(a) === JSON.stringify(b);
}
