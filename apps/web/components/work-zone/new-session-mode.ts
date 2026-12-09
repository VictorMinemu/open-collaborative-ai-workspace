import {
  PERMISSION_MODE_LABELS,
  PERMISSION_MODE_RANK,
  type PermissionMode,
  preferredPermissionMode,
  type WorkZoneUserPreferences,
} from "@ocw/contracts";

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

/**
 * "{Preferred} isn't available here, so this session starts in {Mode}." (D-04), in the plain mode names the chips and
 * the composer show (07.22 D-11, UI-SPEC § 8): "Plan only isn't available here, so this session starts in Ask first."
 */
export function startModeNote(preferred: PermissionMode, mode: PermissionMode): string {
  const label = PERMISSION_MODE_LABELS;
  return `${label[preferred]} isn't available here, so this session starts in ${label[mode]}.`;
}

/**
 * The preference the dialog may use: the loaded one, or none after a failed read (review IN-01: React Query keeps the
 * previous data when a refetch fails, and D-04 says a failed load opens on Ask first).
 */
export function preferencesForStart(query: {
  data: WorkZoneUserPreferences | undefined;
  isError: boolean;
}): WorkZoneUserPreferences | undefined {
  return query.isError ? undefined : query.data;
}

/**
 * A pick survives only while the options shown offer it (review IN-05, the old fallback's rule): Full access picked on
 * one device is dropped when another device does not offer it, so going back never preselects it without a new choice.
 * No option list at all keeps it.
 */
export function keptPick(
  picked: PermissionMode | null,
  options: readonly StartModeOption[],
): PermissionMode | null {
  if (!picked || options.length === 0) return picked;
  return options.some((o) => o.value === picked && o.available) ? picked : null;
}

/** The dialog's fallback: Ask first (`default`), never recorded as the person's last used mode. */
const ASK_FIRST: StartMode = { mode: "default", note: null, remember: false };

/**
 * An available pick wins for this session. Until the device's controls have loaded (`optionsFinal`; also after they
 * failed) the preference stays out and the dialog shows Ask first (review WR-03: the legacy list shown meanwhile is not
 * what the device offers). Then the preferred mode (Ask first while the preferences load or after a failed load); a
 * preferred mode the device, runtime or model does not offer is lowered to the highest available mode under it on
 * `PERMISSION_MODE_RANK` (as the API's `highestAvailableMode`), else the first available option in display order, with
 * the note. Nothing available at all = Ask first.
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
  if (!optionsFinal) return ASK_FIRST;

  const available = options.filter((o) => o.available);
  if (available.length === 0) return ASK_FIRST;
  const preferred = prefs ? preferredPermissionMode(prefs) : "default";
  if (isAvailable(preferred)) return { mode: preferred, note: null, remember: !!prefs };

  const under = available
    .filter((o) => PERMISSION_MODE_RANK[o.value] < PERMISSION_MODE_RANK[preferred])
    .sort((a, b) => PERMISSION_MODE_RANK[b.value] - PERMISSION_MODE_RANK[a.value])[0];
  const mode = (under ?? available[0])?.value ?? preferred;
  return { mode, note: startModeNote(preferred, mode), remember: false };
}
