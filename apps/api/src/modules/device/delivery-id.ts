import { deviceCommands, type Tx, tenantOf } from "@ocw/db";
import { and, count, desc, eq, sql } from "drizzle-orm";
import { conflict } from "../../lib/errors";

/**
 * A prompt that goes on (another account, a limit that ended, a process that was lost) is sent to its device again. The
 * runtime there may remember every message id it has had and drop a second one without a word, so the turn would never
 * end: Claude Code does, whether the first message was answered or not, in the same process and after a resume.
 *
 * So each delivery writes the prompt's id differently: a UUID is the same in upper and lower case (RFC 9562), and the
 * runtime compares text. Which letters are upper case counts the deliveries. The platform's id never changes: what the
 * device sends is read back to it (`canonicalPromptIds`), and a device of any version needs to know nothing about it.
 * One command keeps its writing however often it is replayed, so the runtime still drops a true duplicate.
 *
 * The count is the prompt's stored commands, which are written under the session's lock and never deleted while the
 * session lives, so it survives a restart of the API. An id with n letters has 2^n writings, usually hundreds or more;
 * a prompt that has used them all fails with a reason and is never sent with one its runtime may know.
 */

export const SENT_TOO_OFTEN =
  "This message has been sent to the computer too many times. Write it again to go on in the same conversation.";

const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

/** `id` as its `nth` delivery writes it, the first (0) in lower case; null once every writing is used. */
export function deliveryId(id: string, nth: number): string | null {
  let bit = 0;
  if (nth >= 2 ** id.replace(/[^a-f]/giu, "").length) return null;
  return id.toLowerCase().replace(/[a-f]/gu, (c) => (Math.floor(nth / 2 ** bit++) % 2 ? c.toUpperCase() : c));
}

/** A session never changes its device, and the index of the commands starts with it. */
type SessionOf = { deviceId: string; workSessionId: string };

const deliveriesOf = (tx: Tx, { deviceId, workSessionId }: SessionOf, promptId: string) =>
  and(
    eq(deviceCommands.organizationId, tenantOf(tx).organizationId),
    eq(deviceCommands.deviceId, deviceId),
    eq(deviceCommands.workSessionId, workSessionId),
    eq(deviceCommands.kind, "prompt"),
    sql`${deviceCommands.payload}->>'promptId'=${promptId}`,
  );

/** `id`: null = it wrote the prompt's id as the platform does. */
async function lastDelivery(tx: Tx, of: SessionOf, promptId: string) {
  const [last] = await tx
    .select({ id: sql<string | null>`${deviceCommands.payload}->>'deliveryId'` })
    .from(deviceCommands)
    .where(deliveriesOf(tx, of, promptId))
    .orderBy(desc(deviceCommands.createdAt), desc(deviceCommands.id))
    .limit(1);
  return last;
}

/** How the next delivery of a prompt writes its id; null when no unused writing is left. */
export async function nextDeliveryId(tx: Tx, of: SessionOf, promptId: string) {
  const [before] = await tx
    .select({ n: count() })
    .from(deviceCommands)
    .where(deliveriesOf(tx, of, promptId));
  return deliveryId(promptId, before?.n ?? 0);
}

/** The private fields of a command about prompt `promptId` or its running turn. The caller holds the session lock. */
export async function deliveryFields(
  tx: Tx,
  cmd: { deviceId: string; workSessionId: string | null; kind: string; payload: Record<string, unknown> },
): Promise<{ deliveryId?: string; targetDeliveryId?: string }> {
  if (!cmd.workSessionId || (cmd.kind !== "prompt" && cmd.kind !== "interrupt")) return {};
  const of = { deviceId: cmd.deviceId, workSessionId: cmd.workSessionId };
  const fields: { deliveryId?: string; targetDeliveryId?: string } = {};
  const { promptId, controlTarget } = cmd.payload;
  if (cmd.kind === "prompt" && typeof promptId === "string") {
    const id = await nextDeliveryId(tx, of, promptId);
    if (id === null) throw conflict(SENT_TOO_OFTEN, "sent_too_often");
    if (id !== promptId) fields.deliveryId = id;
  }
  const target = (controlTarget as { promptId?: unknown } | undefined)?.promptId;
  if (typeof target === "string") {
    const last = await lastDelivery(tx, of, target);
    if (last?.id) fields.targetDeliveryId = last.id;
  }
  return fields;
}

/** Whether prompt `promptId` was sent again after the delivery that the device writes `asDelivered`. */
export async function isEarlierDelivery(tx: Tx, of: SessionOf, promptId: string, asDelivered: string) {
  const last = await lastDelivery(tx, of, promptId);
  return !!last && (last.id ?? promptId) !== asDelivered;
}

/** The payload as the device gets it: every id written as its delivery wrote it, the private fields gone. */
export function withDeliveryIds(payload: Record<string, unknown>): Record<string, unknown> {
  const { deliveryId: own, targetDeliveryId, ...wire } = payload;
  if (typeof own === "string") wire.promptId = own;
  const target = wire.controlTarget as { promptId?: unknown } | undefined;
  // The target of an ordinary turn is the turn itself; a steer and a stop name another one.
  const running = targetDeliveryId ?? (target?.promptId === payload.promptId ? own : undefined);
  if (target && typeof running === "string") wire.controlTarget = { ...target, promptId: running };
  return wire;
}

/** How the device wrote the prompt of its event, which says of which delivery it tells. Before `canonicalPromptIds`. */
export function eventDeliveryId(frame: unknown): string | undefined {
  const { event } = (frame ?? {}) as { event?: { promptId?: unknown } | null };
  return typeof event?.promptId === "string" ? event.promptId : undefined;
}

/**
 * Reads the prompt ids of a frame from a device back to the platform's own writing, in place, before anything else sees
 * them: the one place where a device's writing enters. Returns the writing of a frame that asks for an answer about its
 * prompt, which the answer has to repeat.
 */
export function canonicalPromptIds(frame: unknown): { promptId: string; asDelivered: string } | null {
  if (typeof frame !== "object" || frame === null) return null;
  const {
    event,
    receipt,
    promptId: raw,
  } = frame as { event?: unknown; receipt?: unknown; promptId?: unknown };
  for (const part of [frame, event, receipt]) {
    if (typeof part !== "object" || part === null) continue;
    const ids = part as Record<string, unknown>;
    for (const key of ["promptId", "intoPromptId"]) {
      const id = ids[key];
      if (typeof id === "string" && UUID_RE.test(id)) ids[key] = id.toLowerCase();
    }
  }
  return typeof raw === "string" && UUID_RE.test(raw)
    ? { promptId: raw.toLowerCase(), asDelivered: raw }
    : null;
}
