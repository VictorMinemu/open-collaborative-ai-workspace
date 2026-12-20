import { FolderCommand, FOLDER_LIMITS as L } from "@ocw/contracts";
import {
  deviceCommands,
  localFolderLeases as leases,
  localFolderReceipts as receipts,
  type Tx,
  workSessions,
} from "@ocw/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { JobData } from "../../lib/jobs";
import type { DeviceRef } from "../device";
import { withSessionCreator } from "../skills";
import { type FolderServices, lockFolder } from "./grants";
import { type FolderLease, lockLease } from "./leases";
import { followupId } from "./proof";
import { cancelNeverDispatched } from "./snapshots";
import { closePreparation, ensureHandoff, retryFolderCommand } from "./stop";

type Target = JobData<"local_folder.supervise">;
export function watchLease(tx: Tx, s: FolderServices, key: Target, next = Date.now() + L.executionMs) {
  return s.core.jobs.sendInTx(tx, "local_folder.supervise", key, { startAfter: new Date(next) });
}

/** One scheduled check follows a generation. No local bridge or process
 * memory is required to close a stale lease after an API restart. */
export async function superviseLease(s: FolderServices, key: Target, now = Date.now()) {
  const { organizationId, ownerId, preparationId } = key;
  return s.core.db.withTenant({ organizationId, userId: ownerId }, async (tx) => {
    const [hint] = await tx
      .select({ id: leases.sessionId, folderId: leases.folderId })
      .from(leases)
      .where(and(eq(leases.preparationId, preparationId), eq(leases.ownerUserId, ownerId)));
    if (!hint) return;
    const [session] = hint.id
      ? await tx
          .select()
          .from(workSessions)
          .where(and(eq(workSessions.id, hint.id), eq(workSessions.folderPreparationId, preparationId)))
          .for("update")
      : [];
    const root = await lockFolder(tx, hint.folderId);
    const l = root && (await lockLease(tx, preparationId));
    if (!l || !root || l.ownerUserId !== ownerId || l.organizationId !== organizationId) return;
    if (hint.id !== l.sessionId) {
      await watchLease(tx, s, key, now + 1000);
      return;
    }
    if (l.phase === "released") {
      if (!l.releaseId) throw Error("Missing origin release");
      if (!l.originReleasedAt) await retryFolderCommand(tx, s, l.originDeviceId, l.releaseId);
      let waiting = !l.originReleasedAt;
      if (l.dispatchedAt) {
        const id = followupId(l.releaseId, "cleanup");
        const [confirmed] = await tx
          .select({ id: receipts.id })
          .from(receipts)
          .where(
            and(
              eq(receipts.preparationId, l.preparationId),
              eq(receipts.kind, "cleanup"),
              eq(receipts.operationId, id),
            ),
          );
        if (!confirmed) {
          await retryFolderCommand(tx, s, l.serviceDeviceId, id);
          waiting = true;
        }
      }
      if (l.originReleasedAt && l.disposition !== "pending" && l.disposition !== "waiting") {
        const id = followupId(l.releaseId, "forget");
        const [confirmed] = await tx
          .select({ id: receipts.id })
          .from(receipts)
          .where(
            and(
              eq(receipts.preparationId, l.preparationId),
              eq(receipts.kind, "cleanup"),
              eq(receipts.operationId, id),
            ),
          );
        if (!confirmed) {
          await retryFolderCommand(tx, s, l.originDeviceId, id);
          waiting = true;
        }
      }
      if (!waiting) {
        // A pending review may be discarded or expire after the service and
        // origin have acknowledged release. Follow it until local retirement.
        if (l.disposition === "pending") await watchLease(tx, s, key, now + L.claimMs);
        return;
      }
    } else if (l.phase === "executing") {
      if (!session || !s.finishSession) throw Error("Missing folder session");
      const until = Date.parse(l.lastContactAt ?? "") + L.executionMs;
      if (root.revokedAt || !Number.isFinite(until) || now >= until)
        await s.finishSession(tx, session, "authority");
      else {
        await watchLease(tx, s, key, until);
        return;
      }
    } else if (l.phase === "preparing" || l.phase === "staged") {
      const until = Date.parse(l.dispatchedAt ?? l.createdAt) + L.claimMs;
      if (root.revokedAt || now >= until) {
        if (l.dispatchedAt) await closePreparation(tx, s, l, root, "deadline");
        else await cancelNeverDispatched(tx, s, l, root);
      }
    } else if (l.phase === "closing" && l.stopId)
      await retryFolderCommand(tx, s, l.serviceDeviceId, l.stopId);
    else if (l.phase === "stopped" && !l.handoffId && !l.discardedBy) await ensureHandoff(tx, s, l, true);
    await watchLease(tx, s, key, now + L.executionMs);
  });
}

async function failedStage(
  tx: Tx,
  s: FolderServices,
  device: DeviceRef,
  id: string,
  payload: unknown,
  why: string,
) {
  const parsed = FolderCommand.safeParse(payload);
  if (!parsed.success || parsed.data.action !== "stage" || parsed.data.operationId !== id) return;
  const g = parsed.data.generation;
  if (device.deviceId !== g.serviceDeviceId || device.organizationId !== g.organizationId) return;
  await withSessionCreator(tx, g.ownerId, async () => {
    const root = await lockFolder(tx, g.folderId);
    const l = root && (await lockLease(tx, g.preparationId));
    if (
      !l ||
      !root ||
      !matchesDispatch(l, id, device) ||
      l.sessionId ||
      l.stopId ||
      l.generation !== g.generation
    )
      return;
    await closePreparation(tx, s, l, root, why);
  });
}
function matchesDispatch(l: FolderLease, id: string, d: DeviceRef) {
  return (
    l.stageId === id &&
    l.serviceDeviceId === d.deviceId &&
    l.serviceOwnerId === d.ownerUserId &&
    l.organizationId === d.organizationId
  );
}
/** Only use the generation of a server-issued Stage. There is no open
 * session to discover a preparation from before the binding transaction. */
export async function serviceOffline(
  tx: Tx,
  s: FolderServices,
  device: DeviceRef,
  reason: "offline" | "capability" = "offline",
) {
  const pending = await tx
    .select({ id: deviceCommands.id, payload: deviceCommands.payload })
    .from(deviceCommands)
    .where(
      and(
        eq(deviceCommands.deviceId, device.deviceId),
        eq(deviceCommands.kind, "folder.command"),
        inArray(deviceCommands.status, ["sent", "pending"]),
        sql`${deviceCommands.payload}->>'action'='stage'`,
      ),
    );
  for (const row of pending) await failedStage(tx, s, device, row.id, row.payload, reason);
}
export async function handleRejectedStage(
  s: FolderServices,
  d: DeviceRef,
  row: typeof deviceCommands.$inferSelect,
) {
  if (row.kind !== "folder.command" || row.deviceId !== d.deviceId || row.status !== "failed") return;
  await s.core.db.withTenant({ organizationId: d.organizationId, userId: null }, (tx) =>
    failedStage(tx, s, d, row.id, row.payload, "stage_failed"),
  );
}
