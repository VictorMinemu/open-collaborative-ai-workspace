import {
  PERMISSION_MODE_RANK,
  type PermissionMode,
  preferredPermissionMode,
  type WorkZoneUserPreferences,
} from "@ocw/contracts";
import { permissionModeMeta } from "./meta";

/**
 * 07.13.1.1.3 D-04, ADR-0050: which permission mode the New session dialog shows. The person's own server preference
 * (`GET /me/work-zone-preferences`) only preselects; the API still decides every start mode (ADR-0012), so this file
 * never widens what the device offers. Pure, so every case is unit-tested.
 */

export type StartModeOption = { value: PermissionMode; available: boolean };

export type StartMode = {
  /** The mode the dialog shows and the start request names. */
  mode: PermissionMode;
  /** One muted line under Permissions when the preferred mode was lowered, else null. */
  note: string | null;
  /** False = the person did not choose this mode (lowered, or no preference loaded): send `rememberMode: false` (D-03). */
  remember: boolean;
};

const label = (mode: PermissionMode) => permissionModeMeta(mode)?.label ?? mode;

/** "{Preferred} isn't available here, so this session starts in {Mode}." (D-04) */
export function startModeNote(preferred: PermissionMode, mode: PermissionMode): string {
  return `${label(preferred)} isn't available here, so this session starts in ${label(mode)}.`;
}

/**
 * An available pick wins for this session; else the preferred mode (Supervised while the preferences load or after a
 * failed load); a preferred mode the device, runtime or model does not offer is lowered to the highest available mode
 * under it on `PERMISSION_MODE_RANK` (as the API's `highestAvailableMode`), else the first available option in display
 * order. The note shows only once the device's controls have loaded (`optionsFinal`), so it never flashes on open.
 */
export function resolveStartMode(input: {
  prefs: WorkZoneUserPreferences | undefined;
  picked: PermissionMode | null;
  options: readonly StartModeOption[];
  optionsFinal: boolean;
}): StartMode {
  const { prefs, picked, options, optionsFinal } = input;
  const isAvailable = (mode: PermissionMode) => options.some((o) => o.value === mode && o.available);
  if (picked && isAvailable(picked)) return { mode: picked, note: null, remember: true };

  const preferred = prefs ? preferredPermissionMode(prefs) : "default";
  if (options.length === 0) return { mode: preferred, note: null, remember: !!prefs };
  if (isAvailable(preferred)) return { mode: preferred, note: null, remember: !!prefs };

  const available = options.filter((o) => o.available);
  if (available.length === 0) return { mode: preferred, note: null, remember: false };
  const under = available
    .filter((o) => PERMISSION_MODE_RANK[o.value] < PERMISSION_MODE_RANK[preferred])
    .sort((a, b) => PERMISSION_MODE_RANK[b.value] - PERMISSION_MODE_RANK[a.value])[0];
  const mode = (under ?? available[0])?.value ?? preferred;
  return { mode, note: optionsFinal ? startModeNote(preferred, mode) : null, remember: false };
}
