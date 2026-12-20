import type { Tx } from "@ocw/db";
import { z } from "zod";
import { sha256Hex } from "../../lib/crypto";
import type { PermissionService } from "../organization";
import { isVerifiedDeviceSocket, lockLiveDevice, type VerifiedDeviceSocket } from "./auth";

/** A correlation for an internal, transient delivery. It cannot admit an HTTP
 * request or a socket. Owner and public-key identifiers stay out of the envelope. */
export const DeviceRelay = z.strictObject({
  d: z.uuid(),
  c: z.uuid(),
  g: z.int().positive(),
  e: z.int().positive(),
  h: z.string().regex(/^[0-9a-f]{64}$/),
});
export type DeviceRelay = z.infer<typeof DeviceRelay>;

function digest(scope: string, receipt: Omit<DeviceRelay, "h">, org: string, user: string, key: string) {
  return sha256Hex(JSON.stringify([scope, org, user, key, receipt.d, receipt.c, receipt.g, receipt.e]));
}

/** Call only inside a currently authorized write, immediately before publishing. */
export function deviceRelay(socket: VerifiedDeviceSocket, scope: string): DeviceRelay | null {
  if (
    !isVerifiedDeviceSocket(socket) ||
    !socket.binding ||
    !socket.expiresAt ||
    socket.expiresAt <= Date.now()
  )
    return null;
  const { generation: g, connectionId: c, keyId } = socket.binding;
  const ref = { d: socket.deviceId, c, g, e: socket.expiresAt };
  return { ...ref, h: digest(scope, ref, socket.organizationId, socket.ownerUserId, keyId) };
}

/** Only the originating process owns the socket. A peer independently
 * checks the tenant's committed owner, device and connection under lock. */
export async function currentDeviceRelay(tx: Tx, perms: PermissionService, scope: string, ref: DeviceRelay) {
  if (ref.e <= Date.now()) return false;
  const current = await lockLiveDevice(tx, perms, ref.d, "share");
  return (
    !!current &&
    current.state === "bound" &&
    !!current.keyId &&
    current.connectionId === ref.c &&
    current.generation === ref.g &&
    ref.h === digest(scope, ref, current.organizationId, current.ownerUserId, current.keyId) &&
    ref.e > Date.now()
  );
}
