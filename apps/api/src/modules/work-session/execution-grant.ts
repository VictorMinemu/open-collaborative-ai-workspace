import { randomUUID } from "node:crypto";
import {
  normalizeRuntimeTotals,
  RuntimeUsageGrant,
  type RuntimeUsageReceipt,
  type Usage,
} from "@ocw/contracts";
import { deviceCommands, devices, type Tx, tenantOf, workPrompts, workSessions } from "@ocw/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { HttpError } from "../../lib/errors";
import { reserveRuntimeTotal, settleRuntimeTotal } from "../ai-chat";
import type { RealtimeService } from "../realtime";
import type { SessionRow } from "./service";

type Prompt = typeof workPrompts.$inferSelect;
export type ExecutionGrant = NonNullable<Prompt["executionGrant"]>;
/** The server strips this binding on every send. It never contains prompt or account material. */
export const PromptAuthority = z.strictObject({
  grantId: z.uuid(),
  reference: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  version: z.number().int().positive().optional(),
  sessionOwner: z.uuid(),
  deviceOwner: z.uuid(),
  generation: z.number().int().nonnegative(),
  projectId: z.uuid(),
  accountId: z.uuid().nullable(),
  authorUserId: z.uuid(),
  authorAgentId: z.uuid().nullable(),
  controller: z.uuid().nullable(),
  into: z.uuid().nullable(),
});

export function executionModel(model: string | null) {
  return RuntimeUsageGrant.shape.model.safeParse(model).data ?? "runtime-default";
}

/** Issued after author, device, model controls and account have been decided in tryDispatch. */
export async function bindExecution(
  tx: Tx,
  s: SessionRow,
  p: Prompt,
  proxied: boolean,
  issuedSteer?: Pick<ExecutionGrant, "id" | "precision">,
) {
  const [device] = issuedSteer
    ? []
    : await tx.select({ profile: devices.usageReceipts }).from(devices).where(eq(devices.id, s.deviceId));
  const grant: ExecutionGrant = {
    id: issuedSteer?.id ?? randomUUID(),
    organizationId: tenantOf(tx).organizationId,
    sessionId: s.id,
    promptId: p.id,
    deviceId: s.deviceId,
    ownerId: s.createdBy,
    payerId: p.authorUserId,
    actorId: p.authorAgentId ?? p.authorUserId,
    runtime: s.runtime,
    model: executionModel(s.model),
    authority: proxied ? "proxy" : "direct",
    precision: proxied ? null : issuedSteer ? issuedSteer.precision : (device?.profile?.[s.runtime] ?? null),
  };
  if (!proxied) await reserveRuntimeTotal(tx, grant);
  return grant;
}
// Settings may already name the next turn's model. Stopping an issued attempt and
// recording its usage follow the immutable grant attached to the original prompt.
export function matchesIssuedAttempt(
  s: Pick<SessionRow, "id" | "deviceId" | "runtime">,
  p: Prompt,
  g: ExecutionGrant,
) {
  return (
    s.id === g.sessionId &&
    p.organizationId === g.organizationId &&
    s.deviceId === g.deviceId &&
    p.id === g.promptId &&
    p.workSessionId === g.sessionId &&
    p.authorUserId === g.payerId &&
    (p.authorAgentId ?? p.authorUserId) === g.actorId &&
    g.runtime === s.runtime
  );
}

/** Match the precise dispatch in PostgreSQL, including the timestamp's microseconds.
 * A prompt can have more than one command after a change of account. */
export function issuedPromptJoin(s: SessionRow) {
  return and(
    eq(deviceCommands.organizationId, s.organizationId),
    eq(deviceCommands.organizationId, workPrompts.organizationId),
    eq(deviceCommands.workSessionId, s.id),
    eq(deviceCommands.workSessionId, workPrompts.workSessionId),
    eq(deviceCommands.deviceId, s.deviceId),
    eq(deviceCommands.kind, "prompt"),
    inArray(deviceCommands.status, ["sent", "acked"]),
    eq(deviceCommands.createdAt, workPrompts.dispatchedAt),
    sql`${deviceCommands.payload}->>'promptId'=${workPrompts.id}::text`,
  );
}

export function matchesIssuedCommand(
  s: SessionRow,
  p: Prompt,
  g: ExecutionGrant,
  issued: { commandId: string; authority: unknown },
  deviceOwner: string,
  generation: number,
) {
  const proof = PromptAuthority.safeParse(issued.authority).data;
  return !!(
    proof &&
    proof.deviceOwner === deviceOwner &&
    proof.generation === generation &&
    proof.projectId === s.projectId &&
    proof.sessionOwner === g.ownerId &&
    proof.authorUserId === p.authorUserId &&
    proof.authorAgentId === p.authorAgentId &&
    (proof.into ? issued.commandId : proof.grantId) === g.id
  );
}

/** The sole owner transfer can change createdBy mid-turn. A historical grant
 * needs independent evidence from the exact dispatched command before it can
 * settle or identify a control target under a different session owner. */
export async function matchesExistingTurn(tx: Tx, s: SessionRow, p: Prompt, g: ExecutionGrant) {
  if (!matchesIssuedAttempt(s, p, g)) return false;
  if (s.createdBy === g.ownerId) return true;
  if (!p.dispatchedAt || p.steeredInto || s.startedByAgentId) return false;
  const [issued, duplicate] = await tx
    .select({
      commandId: deviceCommands.id,
      authority: sql<unknown>`${deviceCommands.payload}->'promptAuthority'`,
      owner: devices.ownerUserId,
      generation: devices.keyGeneration,
    })
    .from(workPrompts)
    .innerJoin(deviceCommands, issuedPromptJoin(s))
    .innerJoin(
      devices,
      and(eq(devices.id, deviceCommands.deviceId), eq(devices.organizationId, s.organizationId)),
    )
    .where(eq(workPrompts.id, p.id))
    .limit(2);
  return !!issued && !duplicate && matchesIssuedCommand(s, p, g, issued, issued.owner, issued.generation);
}

/** New dispatch and proxy calls require the current owner and selected model. */
export function matchesExecution(
  s: Pick<SessionRow, "id" | "deviceId" | "createdBy" | "runtime" | "model">,
  p: Prompt,
  g: ExecutionGrant,
) {
  return s.createdBy === g.ownerId && matchesIssuedAttempt(s, p, g) && g.model === executionModel(s.model);
}
export async function receiveRuntimeUsage(
  tx: Tx,
  deviceId: string,
  r: RuntimeUsageReceipt,
  realtime: RealtimeService,
): Promise<boolean> {
  const [row] = await tx
    .select({ p: workPrompts, s: workSessions, profile: devices.usageReceipts })
    .from(workPrompts)
    .innerJoin(workSessions, eq(workSessions.id, workPrompts.workSessionId))
    .innerJoin(devices, eq(devices.id, workSessions.deviceId))
    .where(and(eq(workPrompts.id, r.promptId), eq(workSessions.id, r.sessionId), eq(devices.id, deviceId)))
    .for("share");
  const g = row?.p.executionGrant;
  if (
    !row ||
    !g ||
    !row.profile ||
    g.authority !== "direct" ||
    !g.precision ||
    row.profile[g.runtime] !== g.precision ||
    r.id !== g.id ||
    r.grantId !== g.id ||
    r.model !== g.model ||
    r.runtime !== g.runtime ||
    r.ordinal !== 1 ||
    !(await matchesExistingTurn(tx, row.s, row.p, g)) ||
    (r.evidence.coverage !== g.precision && r.evidence.coverage !== "unavailable")
  )
    return false;
  try {
    await settleRuntimeTotal(tx, g, r.evidence, realtime);
    return true;
  } catch (e) {
    if (e instanceof HttpError && e.statusCode === 409) return false;
    throw e;
  }
}
export async function reconcileLegacyUsage(
  tx: Tx,
  s: SessionRow,
  p: Prompt,
  usage: Usage,
  realtime: RealtimeService,
) {
  const g = p.executionGrant;
  if (g?.authority !== "direct" || g.precision || !(await matchesExistingTurn(tx, s, p, g))) return;
  await settleRuntimeTotal(tx, g, normalizeRuntimeTotals(s.runtime, usage), realtime);
}
