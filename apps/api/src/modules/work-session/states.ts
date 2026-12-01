import type { WorkSessionStatus } from "@ocw/contracts";
import type { workPrompts } from "@ocw/db";

/**
 * Leaf constants of the work-session module, with no import of `service.ts`, so that `service.ts` and the files it
 * imports (`settle.ts`, …) read them without an import cycle (07.13.1.1.2 review IN-01).
 */

/** States in which the session is attached (or attaching) to a runtime on its device. */
export const ACTIVE_STATES: WorkSessionStatus[] = [
  "provisioning",
  "idle",
  "running",
  "waiting_approval",
  "host_offline",
];

/** A turn the device holds: sent, or running. Assign to me (07.13.1.1) reads it for the confirm dialog. */
export const IN_FLIGHT: (typeof workPrompts.$inferSelect)["status"][] = ["dispatched", "running"];

/** A canonical uuid (ids the device or a payload names are checked before they reach a uuid column). */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
