import type { WorkTerminalRefusal } from "@ocw/contracts";
import { agents, deviceBotConsents, deviceGrants, devices, projectGrants, type Tx } from "@ocw/db";
import { and, eq, isNull, ne, or, sql } from "drizzle-orm";
import { deviceFacts } from "../device";
import type { PermissionService } from "../organization";
import { loadWorkZonePolicy } from "../work-session";

/**
 * Who may hold a terminal (ADR-0203), decided in the person's own tenant transaction. The one rule every path asks: the
 * list, an opening, each connection, and again whenever access may have changed.
 */

const columns = {
  id: devices.id,
  name: devices.name,
  ownerUserId: devices.ownerUserId,
  shared: devices.shared,
  shareMaxMode: devices.shareMaxMode,
  revokedAt: devices.revokedAt,
  status: devices.status,
  hostKind: devices.hostKind,
  terminalVersion: devices.terminalVersion,
  terminalAvailable: devices.terminalAvailable,
  terminalOptIn: devices.terminalOptIn,
};
export type TerminalDevice = Awaited<ReturnType<typeof ownDevices>>[number];

/** The person's own live computers. Nobody else's is ever read here. */
export const ownDevices = (tx: Tx, userId: string, deviceId?: string) =>
  tx
    .select(columns)
    .from(devices)
    .where(
      and(
        eq(devices.ownerUserId, userId),
        isNull(devices.revokedAt),
        deviceId === undefined ? undefined : eq(devices.id, deviceId),
      ),
    )
    .orderBy(devices.createdAt);

/** A server (or a device that does not say what it is) that somebody besides its owner can put to work. */
async function usedByOthers(tx: Tx, d: TerminalDevice): Promise<boolean> {
  if (d.hostKind === "desktop") return false;
  if (d.shared) return true;
  const [grant] = await tx
    .select({ one: sql`1` })
    .from(deviceGrants)
    .where(and(eq(deviceGrants.deviceId, d.id), isNull(deviceGrants.revokedAt)))
    .limit(1);
  if (grant) return true;
  const [folder] = await tx
    .select({ one: sql`1` })
    .from(projectGrants)
    .where(and(eq(projectGrants.deviceId, d.id), isNull(projectGrants.revokedAt)))
    .limit(1);
  if (folder) return true;
  const [bot] = await tx
    .select({ one: sql`1` })
    .from(deviceBotConsents)
    .innerJoin(agents, eq(agents.id, deviceBotConsents.agentId))
    .where(
      and(
        eq(deviceBotConsents.deviceId, d.id),
        isNull(deviceBotConsents.revokedAt),
        or(isNull(agents.ownerUserId), ne(agents.ownerUserId, d.ownerUserId)),
      ),
    )
    .limit(1);
  return !!bot;
}

/**
 * Whether `userId` may have terminals on `device`, or why not. `offline` comes last: it stops an opening, never a
 * terminal that is already there.
 */
export async function terminalRefusal(
  tx: Tx,
  perms: PermissionService,
  userId: string,
  device: TerminalDevice,
): Promise<WorkTerminalRefusal | null> {
  const user = { kind: "user" as const, userId };
  const facts = deviceFacts(device, userId);
  // `device.use` too: a unit's module access turns Work Zone off through it.
  for (const permission of ["device.use", "device.terminal"] as const)
    if (!(await perms.decide(tx, user, permission, facts)).allowed) return "denied";
  if (!(await loadWorkZonePolicy(tx)).allowTerminals) return "off_policy";
  if (await usedByOthers(tx, device)) return "shared_server";
  if (device.terminalVersion === null) return "unsupported";
  if (!device.terminalOptIn) return "off_device";
  if (!device.terminalAvailable) return "unavailable";
  return device.status === "online" ? null : "offline";
}

/** What ends a terminal that is already open, for each refusal; null = it stays. */
export const endsBecause = (refusal: WorkTerminalRefusal | null) =>
  refusal === null || refusal === "offline" || refusal === "limit"
    ? null
    : refusal === "off_policy" || refusal === "off_device"
      ? refusal
      : ("access_lost" as const);
