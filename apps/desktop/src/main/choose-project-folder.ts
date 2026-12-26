// ADR-0128: "A folder I already have" in New project, on this computer: the system's own folder picker. The path goes to
// the local runtime over the local socket only; the page gets the runtime's reference to the folder and its name.

import type { ChooseProjectFolderResult } from "../shared/ipc";
import { OfferedFolder } from "../shared/ipc";

export interface ChooseProjectFolderDeps {
  /** This app's own paired device, or null. */
  deviceId: string | null;
  /** Opens the picker; null = cancelled. */
  pick: () => Promise<string | null>;
  /** The runtime's `offerFolder`. */
  offer: (path: string) => Promise<unknown>;
  /** The page that asked is still there. */
  active: () => boolean;
}

export async function chooseProjectFolder(
  deviceId: string,
  deps: ChooseProjectFolderDeps,
): Promise<ChooseProjectFolderResult> {
  // Another computer of the person: the page looks through its folders instead.
  if (deps.deviceId === null || deps.deviceId !== deviceId) return { ok: false, reason: "other_device" };
  const path = await deps.pick();
  if (path === null || !deps.active()) return { ok: false, reason: "canceled" };
  const offered = OfferedFolder.safeParse(await deps.offer(path).catch(() => null));
  if (!offered.success) return { ok: false, reason: "failed" };
  if (!offered.data.ok)
    return { ok: false, reason: offered.data.reason === "folder_refused" ? "refused" : "failed" };
  if (offered.data.project) return { ok: false, reason: "in_use" };
  return { ok: true, folder: offered.data.folder, name: offered.data.name };
}
