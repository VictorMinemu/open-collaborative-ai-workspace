import {
  FolderCommand,
  type FolderGeneration,
  sameFolderGeneration,
  supportsFolderCommand,
} from "@ocw/contracts";
import { deviceCommands, type Tx } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import { type DeviceRef, withDeviceHttp } from "../device";
import { type FolderRow, type FolderServices, lockFolder } from "./grants";
import { type FolderLease, generationOf, lockLease } from "./leases";

export type DirectedCommand = Extract<FolderCommand, { generation: unknown }>;
export interface DirectedFolder {
  command: DirectedCommand;
  lease: FolderLease;
  root: FolderRow;
  current: () => boolean;
}
export interface DeviceOperation {
  device: DeviceRef;
  operationId: string;
  linkId: string;
}
/** Resolve a private owner's identity from a platform-issued, addressed command.
 * A service device's user is generally not the source owner. Never select the
 * owner lens from the submitted generation. Lock root, lease, then children. */
export async function withFolderCommand<T>(
  s: FolderServices,
  ref: DeviceOperation,
  work: (tx: Tx, ctx: DirectedFolder) => Promise<T | null>,
  generation?: FolderGeneration,
  mode?: "stage-receipt",
): Promise<T | null> {
  const { device, operationId, linkId } = ref;
  const link = s.hub.folderConnection(device.deviceId);
  if (!link || link.id !== linkId) return null;
  const { organizationId } = device;
  const command = await withDeviceHttp(s.core, device, null, async (tx) => {
    const [row] = await tx
      .select({ payload: deviceCommands.payload })
      .from(deviceCommands)
      .where(
        and(
          eq(deviceCommands.id, operationId),
          eq(deviceCommands.deviceId, device.deviceId),
          eq(deviceCommands.kind, "folder.command"),
        ),
      );
    const parsed = FolderCommand.safeParse(row?.payload);
    if (!parsed.success || !("generation" in parsed.data)) return null;
    return parsed.data;
  });
  if (
    !command ||
    command.operationId !== operationId ||
    command.generation.organizationId !== organizationId ||
    (generation && !sameFolderGeneration(generation, command.generation)) ||
    !supportsFolderCommand(link.capabilities, command, device.deviceId, link.proxy)
  )
    return null;
  const g = command.generation;
  return withDeviceHttp(s.core, device, g.ownerId, async (tx) => {
    const root = await lockFolder(tx, g.folderId);
    if (!root || root.deviceId !== g.originDeviceId || root.ownerUserId !== g.ownerId) return null;
    const lease = await lockLease(tx, g.preparationId);
    if (
      !lease ||
      !sameFolderGeneration(
        g,
        generationOf(
          mode === "stage-receipt" && command.action === "stage" && lease.stageId === operationId
            ? { ...lease, sessionId: null }
            : lease,
        ),
      ) ||
      device.ownerUserId !== (device.deviceId === g.originDeviceId ? g.ownerId : lease.serviceOwnerId) ||
      !link.current()
    )
      return null;
    return work(tx, { root, lease, command, current: link.current });
  });
}
