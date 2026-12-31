import {
  EventTypes,
  WORK_TERMINAL_AUDIT,
  WORK_TERMINAL_LIMITS,
  type WorkTerminal,
  type WorkTerminalEndReason,
} from "@ocw/contracts";
import { devices, type Tx, workTerminals } from "@ocw/db";
import { and, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import type { Core } from "../../core";

/** The rows of a person's own terminals (ADR-0203). RLS lets a transaction see only those of its own user. */

export type TerminalRow = typeof workTerminals.$inferSelect;

/** Tells every API instance that a terminal changed or ended: ids only. Its sockets read the row again. */
export const TERMINAL_CHANGED_CHANNEL = "ocw:wt:changed";

/** A computer's facts changed (shared, unshared, renamed, revoked): the pseudo topic its terminals are re-decided on. */
export const deviceTopic = (deviceId: string) => `terminal-device:${deviceId}`;

/** Whether an access change reaches this person's terminals on this computer. */
export const reaches = (
  ev: { organizationId: string; userIds?: string[]; topics?: string[] },
  who: { organizationId: string; userId: string; deviceId: string | null },
): boolean =>
  ev.organizationId === who.organizationId &&
  (ev.userIds?.includes(who.userId) ||
    (who.deviceId !== null && ev.topics?.includes(deviceTopic(who.deviceId))) ||
    (!ev.userIds && !ev.topics));

export const toTerminal = (r: TerminalRow): WorkTerminal => ({
  id: r.id,
  deviceId: r.deviceId,
  projectId: r.projectId,
  sessionId: r.workSessionId,
  name: r.name,
  state: r.state,
  exitCode: r.exitCode,
  busy: r.busy,
  createdAt: new Date(r.createdAt).toISOString(),
});

/** `null`: no terminal changed, but where one can be opened did. */
export const announce = (core: Core, tx: Tx, userId: string, terminalId: string | null) =>
  core.realtime.appendEvent(tx, `user:${userId}`, EventTypes.workTerminalChanged, { terminalId });

/** Forgets one terminal and writes that it ended. The process on the computer is the caller's to stop. */
export async function endTerminal(
  core: Core,
  tx: Tx,
  row: Pick<TerminalRow, "id" | "userId" | "deviceId" | "projectId" | "workSessionId">,
  reason: WorkTerminalEndReason,
  by: "user" | "system",
): Promise<boolean> {
  const gone = await tx
    .delete(workTerminals)
    .where(eq(workTerminals.id, row.id))
    .returning({ id: workTerminals.id });
  if (!gone.length) return false;
  await core.audit.record(tx, {
    action: WORK_TERMINAL_AUDIT.closed,
    ...(by === "system" ? { actorKind: "system" as const, actorId: null } : {}),
    resourceType: "work_terminal",
    resourceId: row.id,
    deviceId: row.deviceId,
    metadata: {
      reason,
      projectId: row.projectId,
      ...(row.workSessionId ? { workSessionId: row.workSessionId } : {}),
    },
  });
  await announce(core, tx, row.userId, row.id);
  return true;
}

/** Rows nothing stands behind: a computer that was removed, an opening nobody answered. */
export async function prune(core: Core, tx: Tx, userId: string): Promise<string[]> {
  const stale = await tx
    .select({ row: workTerminals, revoked: isNotNull(devices.revokedAt) })
    .from(workTerminals)
    .innerJoin(devices, eq(devices.id, workTerminals.deviceId))
    .where(
      and(
        eq(workTerminals.userId, userId),
        or(
          isNotNull(devices.revokedAt),
          and(
            eq(workTerminals.state, "starting"),
            sql`${workTerminals.startedAt} < now() - make_interval(secs => ${WORK_TERMINAL_LIMITS.startTimeoutMs / 1000})`,
          ),
        ),
      ),
    );
  const ended: string[] = [];
  for (const { row, revoked } of stale)
    if (await endTerminal(core, tx, row, revoked ? "access_lost" : "failed", "system")) ended.push(row.id);
  return ended;
}

export const ownTerminals = (tx: Tx, userId: string, deviceId?: string) =>
  tx
    .select()
    .from(workTerminals)
    .where(
      and(
        eq(workTerminals.userId, userId),
        deviceId === undefined ? undefined : eq(workTerminals.deviceId, deviceId),
      ),
    )
    .orderBy(workTerminals.createdAt, workTerminals.id);

/** A terminal of this person on a computer that is still theirs. */
export async function ownTerminal(tx: Tx, userId: string, id: string): Promise<TerminalRow | null> {
  const [found] = await tx
    .select({ row: workTerminals })
    .from(workTerminals)
    .innerJoin(devices, eq(devices.id, workTerminals.deviceId))
    .where(
      and(
        eq(workTerminals.id, id),
        eq(workTerminals.userId, userId),
        eq(devices.ownerUserId, userId),
        isNull(devices.revokedAt),
      ),
    )
    .limit(1);
  return found?.row ?? null;
}
