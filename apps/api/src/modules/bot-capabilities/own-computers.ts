import type { TurnComputer } from "@ocw/contracts";
import { devices, type Tx } from "@ocw/db";
import { and, desc, eq, isNull, sql } from "drizzle-orm";

/** The computer can offer its folders now: connected, able to list them, and its owner lets it add projects. */
const offersFolders = (d: typeof devices.$inferSelect): boolean =>
  d.status === "online" &&
  (d.hostKind === "desktop" || d.hostKind === "service") &&
  d.projectFoldersSupported &&
  d.projectCreateVersion !== null &&
  d.projectRootConfigured &&
  d.projectCreateEnabled;

/**
 * ADR-0185: the computers `userId` paired, connected ones first, then the last seen. Only their own, never one shared
 * with them: names, states and ids, never a folder or a path. Read for the turn and again on every `ocw_computer` call.
 */
export async function listOwnComputers(tx: Tx, userId: string): Promise<TurnComputer[]> {
  const rows = await tx
    .select()
    .from(devices)
    .where(and(eq(devices.ownerUserId, userId), isNull(devices.revokedAt)))
    .orderBy(sql`(${devices.status} = 'online') desc`, desc(devices.lastSeenAt), devices.id);
  return rows.map((d) => ({
    id: d.id,
    name: d.name.trim().slice(0, 120) || "Computer",
    platform: (d.platform ?? "").slice(0, 32),
    connected: d.status === "online",
    folders: offersFolders(d),
  }));
}
