import { type Tx, tenantOf } from "@ocw/db";
import type { Core } from "../../core";
import type { JobData } from "../../lib/jobs";

type Device = JobData<"device.reconcile_sessions">;
export type OfflineCheck = (device: Device) => Promise<void>;

/**
 * Changing a binding clears the old connection, so that connection's grace
 * timer can no longer win. Persist the follow-up with the original change.
 * The same operation runs after commit to avoid waiting for a worker. Both
 * attempts lock the current device in the session module's system transaction,
 * where an online replacement wins even if it connects before the job runs.
 */
export async function reconcileAfterCommit(core: Core, tx: Tx, device: Device, check?: OfflineCheck) {
  const scheduled = await core.jobs.sendInTx(tx, "device.reconcile_sessions", device);
  if (!scheduled) throw new Error("Device session reconciliation could not be scheduled");
  if (check)
    tenantOf(tx).afterCommit(async () => {
      try {
        await check(device);
      } catch {
        core.log.warn({ deviceId: device.deviceId }, "Device session reconciliation deferred");
      }
    });
}
