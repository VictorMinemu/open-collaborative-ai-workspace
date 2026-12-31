import type { WorkSessionLifecycle, WorkSessionStatus } from "@ocw/contracts";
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

/** Attached, or on its way back, with no turn under way: going from one to another is no activity of the session. */
export const AT_REST: ReadonlySet<WorkSessionStatus> = new Set(["provisioning", "idle", "host_offline"]);

/** Drafts live in host admission, never on the link or in an active session row.
 * Explicitly reopening a terminal session is a controller action. A device may
 * report completion or failure, but it cannot park, archive, or reopen work. */
type Source = "admission" | "platform" | "device" | "retained" | "reopen";
type Edges = Partial<Record<Source, readonly WorkSessionStatus[]>>;
const end = ["completed", "failed"] as const;
const close = [...end, "host_offline", "archived"] as const;
const terminal = { platform: ["archived"], reopen: ["provisioning"] } as const;
const transitions: Record<WorkSessionLifecycle, Edges> = {
  draft: { admission: ["provisioning"] },
  provisioning: { platform: ["idle", "running", ...close], device: ["idle", "running", ...end] },
  idle: { platform: ["provisioning", "running", ...close], device: ["running", ...end] },
  running: {
    platform: ["provisioning", "waiting_approval", "idle", ...close],
    device: ["waiting_approval", "idle", ...end],
  },
  waiting_approval: {
    platform: ["provisioning", "running", "idle", ...close],
    device: ["running", "idle", ...end],
  },
  host_offline: {
    platform: ["provisioning", "idle", "running", "waiting_approval", ...end, "archived"],
    retained: end,
  },
  completed: terminal,
  failed: terminal,
  archived: {},
};

export function mayTransition(from: WorkSessionLifecycle, to: WorkSessionStatus, source: Source) {
  return transitions[from][source]?.includes(to) === true;
}

/** A turn the device holds: sent, or running. Assign to me (07.13.1.1) reads it for the confirm dialog. */
export const IN_FLIGHT: (typeof workPrompts.$inferSelect)["status"][] = ["dispatched", "running"];

/** A canonical uuid (ids the device or a payload names are checked before they reach a uuid column). */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
