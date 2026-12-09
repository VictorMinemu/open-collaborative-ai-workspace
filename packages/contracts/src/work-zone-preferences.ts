import { z } from "zod";
import { PermissionMode } from "./session-events";

/**
 * Phase 07.13.1.1.3 (D-01, D-02, D-04; ADR-0050): a member's own Work Zone start preference, stored on the server so it
 * follows them across web, desktop and phone. It only chooses what the New session dialog preselects; the API still
 * decides every start mode (ADR-0012: org policy ∩ device opt-in ∩ grain). No row = `DEFAULT_WORK_ZONE_USER_PREFERENCES`.
 * `lastPermissionMode` is written only by the API (D-03: the person's own explicit start or accepted mode change), never
 * by a client, which is why the update request is strict.
 */
export const WorkZoneUserPreferences = z.object({
  defaultPermissionMode: PermissionMode,
  rememberLastMode: z.boolean(),
  lastPermissionMode: PermissionMode.nullable(),
});
export type WorkZoneUserPreferences = z.infer<typeof WorkZoneUserPreferences>;

/** `PUT /me/work-zone-preferences`: the two editable keys, at least one, nothing else (no `lastPermissionMode`). */
export const UpdateWorkZoneUserPreferencesRequest = z
  .strictObject({
    defaultPermissionMode: PermissionMode.optional(),
    rememberLastMode: z.boolean().optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), { message: "nothing to update" });
export type UpdateWorkZoneUserPreferencesRequest = z.infer<typeof UpdateWorkZoneUserPreferencesRequest>;

/** What a member without a saved row gets: Ask first (`default`), remember the last mode, none used yet. */
export const DEFAULT_WORK_ZONE_USER_PREFERENCES: Readonly<WorkZoneUserPreferences> = {
  defaultPermissionMode: "default",
  rememberLastMode: true,
  lastPermissionMode: null,
};

/**
 * D-04: the mode the New session dialog opens on, before it is lowered to what the chosen device, runtime and model
 * offer: the last used mode while remembering is on and one exists, else the member's default.
 */
export function preferredPermissionMode(p: WorkZoneUserPreferences): PermissionMode {
  return p.rememberLastMode && p.lastPermissionMode ? p.lastPermissionMode : p.defaultPermissionMode;
}
