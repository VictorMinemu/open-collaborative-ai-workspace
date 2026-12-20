import { ADAPTIVE_LIMITS, Id, InventoryArguments, PRIVATE_BOT_CHAT_KINDS } from "@ocw/contracts";
import { adaptiveClaims, adaptivePredictions, agentTurns, type Tx, tenantOf } from "@ocw/db";
import { and, count, eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { reviewEvent } from "../../lib/delegation-boundary";
import { HttpError } from "../../lib/errors";
import { adaptiveClock, approvalParent } from "../approval";
import { createConversationAccess } from "../chat";
import { inventoryCall } from "./adaptive-descriptor";
import { adaptiveChanged, digest } from "./adaptive-identity";
import { adaptiveDeadline, canReserveRead } from "./adaptive-reservation";
import type { ManualLookup } from "./adaptive-review";
import { liveAdaptiveStatus, lockAdaptiveRule } from "./adaptive-view";
import type { ApprovalForCallInput } from "./request";

const BUDGET_MS = 30000;
type Turn = typeof agentTurns.$inferSelect;
export type AdaptiveClaim = Readonly<{
  id: string;
  executionId: string;
  ruleId: string;
  revision: number;
  eventId: string;
  agentId: string;
  version: string;
  binding: string;
  deadline: number;
  activationId: string;
  commitment: string;
}>;
export type AdaptiveReservation = (tx: Tx, executionId: string) => Promise<AdaptiveClaim>;
const binding = (url: string, installationId: string, record: number, tool: string) =>
  digest(["inventory_availability", 1, url, installationId, record, tool]);
const versionOf = async (tx: Tx, eventId: string) => {
  const result = await tx.execute(
    sql`select xmin::text as version from app.agent_turns where event_id=${eventId}`,
  );
  const value = result.rows[0]?.version;
  if (typeof value !== "string" || !value) throw adaptiveChanged();
  return value;
};

/** A prepared result carries only a transaction-bound reservation function.
 * The generic gate cannot redeem it, and it is useless before the ordinary claim. */
export async function prepareAdaptiveReservation(
  core: Core,
  tx: Tx,
  t: Turn,
  c: ApprovalForCallInput,
  review: ManualLookup,
  hash: string,
): Promise<AdaptiveReservation | null> {
  if (review.returning || !c.inventory || !c.source.id || !review.row.enrolledAt) return null;
  const args = InventoryArguments.parse(c.args);
  const row = review.row;
  const { activation, status, series, identity } = await liveAdaptiveStatus(core, tx, row);
  const expires = activation ? Date.parse(activation.expiresAt) : 0;
  if (!activation || !identity.server.url) return null;
  const [recent] = await tx
    .select({ n: count() })
    .from(adaptiveClaims)
    .where(
      and(
        eq(adaptiveClaims.familyId, row.familyId),
        sql`${adaptiveClaims.createdAt}>clock_timestamp()-interval '1 minute'`,
      ),
    );
  const [prior] = await tx
    .select({ id: adaptivePredictions.id })
    .from(adaptivePredictions)
    .where(and(eq(adaptivePredictions.ruleId, row.id), eq(adaptivePredictions.eventId, t.eventId)))
    .limit(1);
  const requiresArgs = sql`select (tool_flags->${c.tool}::text->>'approval')='always' as offered from app.agent_turns where event_id=${t.eventId}`;
  const offered = (await tx.execute(requiresArgs)).rows[0]?.offered === true;
  if (
    !canReserveRead({
      now: series.now,
      mode: status.state,
      eligible: series.evidence.reason === "eligible",
      activeSigner: !!status.approvedBy,
      expires,
      remaining: ADAPTIVE_LIMITS.callsPerMinute - (recent?.n ?? ADAPTIVE_LIMITS.callsPerMinute),
      unresolved: !!series.open || !!prior,
      matching: row.recordId === args.id && row.installationId === c.source.id,
      inTurn: t.tools.includes(c.tool) && !t.doneAt && !t.stoppedAt,
      offered,
    })
  )
    return null;
  const exact = binding(identity.server.url, c.source.id, args.id, c.tool);
  const occurrence = digest([
    "adaptive.automatic",
    1,
    review.occurrence,
    activation.id,
    series.family.epoch,
    hash,
  ]);
  const deadline = adaptiveDeadline(series.now, expires, BUDGET_MS);
  if (!deadline) return null;
  let used = false;
  return async (current, executionId) => {
    if (used || tx !== current || tenantOf(tx).userId !== row.requesterId) throw adaptiveChanged();
    used = true;
    const value = await tx.execute(
      sql`select app.reserve_adaptive(${row.id},${activation.id},${executionId},${hash},${occurrence},${new Date(deadline).toISOString()}) as id`,
    );
    const key = Id.safeParse(value.rows[0]?.id);
    if (!key.success) throw adaptiveChanged();
    const version = await versionOf(tx, t.eventId);
    await core.audit.record(
      tx,
      reviewEvent("adaptive.claim", {
        resourceId: key.data,
        requesterId: row.requesterId,
        agentId: row.agentId,
        eventId: t.eventId,
        targetId: row.installationId,
        revision: row.revision,
        correlationId: executionId,
      }),
    );
    return Object.freeze({
      id: key.data,
      executionId,
      ruleId: row.id,
      revision: row.revision,
      eventId: t.eventId,
      agentId: t.agentId,
      version,
      deadline,
      activationId: activation.id,
      binding: exact,
      commitment: series.evidenceDigest,
    });
  };
}

/** claimToolCall has already tainted the turn. We require that exact committed
 * row version. Stop, an intervening read, a newer cap claim or any other turn
 * change invalidates the reservation. No flag is reset to dispatch the read. */
export async function startAdaptiveCall(
  core: Core,
  tx: Tx,
  claim: AdaptiveClaim,
  input: { url: string; installationId: string; tool: string; args: unknown },
) {
  const [turn] = await tx
    .select()
    .from(agentTurns)
    .where(eq(agentTurns.eventId, claim.eventId))
    .for("update");
  const args = InventoryArguments.safeParse(input.args);
  if (
    !args.success ||
    !turn ||
    turn.userId !== tenantOf(tx).userId ||
    turn.agentId !== claim.agentId ||
    turn.stoppedAt ||
    turn.doneAt ||
    !turn.tainted ||
    turn.memberData ||
    turn.sessionOutputRead ||
    turn.taskId ||
    turn.chainId ||
    turn.originKind !== "mention" ||
    turn.originRef ||
    turn.attachmentReads ||
    turn.contextReads ||
    turn.webCalls ||
    turn.sandboxCalls ||
    !turn.tools.includes(input.tool) ||
    claim.binding !== binding(input.url, input.installationId, args.data.id, input.tool) ||
    claim.version !== (await versionOf(tx, claim.eventId)) ||
    (await approvalParent(tx, claim.eventId))
  )
    return null;
  try {
    const row = await lockAdaptiveRule(tx, claim.ruleId, claim.revision);
    const { series, status, identity, activation } = await liveAdaptiveStatus(core, tx, row, claim.id);
    if (
      series.evidenceDigest !== claim.commitment ||
      status.state !== "active" ||
      !activation ||
      activation.id !== claim.activationId ||
      row.requesterId !== turn.userId ||
      row.agentId !== turn.agentId ||
      row.recordId !== args.data.id ||
      identity.server.url !== input.url ||
      row.installationId !== input.installationId ||
      identity.tool.openclawName !== input.tool ||
      !inventoryCall({
        ...identity,
        allowed: core.env.OCW_INVENTORY_ENDPOINTS,
        args: args.data,
        account: null,
        outside: false,
      }) ||
      !(await createConversationAccess(core).isReadable(tx, turn.userId, turn.conversationId, {
        kinds: PRIVATE_BOT_CHAT_KINDS,
      }))
    )
      return null;
    const now = await adaptiveClock(tx);
    if (now >= claim.deadline) return null;
    const started = await tx.execute(
      sql`select app.start_adaptive(${claim.id},${claim.executionId},${claim.version}) as started`,
    );
    return started.rows[0]?.started === true
      ? { url: input.url, args: args.data, timeoutMs: claim.deadline - now }
      : null;
  } catch (error) {
    if (error instanceof HttpError) return null;
    throw error;
  }
}
export async function finishAdaptiveCall(
  core: Core,
  tx: Tx,
  claim: Pick<AdaptiveClaim, "id" | "executionId">,
  result: "succeeded" | "unknown" | "failed" | "denied" | "timeout",
) {
  const reply = await tx.execute(
    sql`select app.finish_adaptive(${claim.id},${claim.executionId},${result}) as outcome`,
  );
  const outcome = reply.rows[0]?.outcome;
  if (!outcome) return false;
  await core.audit.record(
    tx,
    reviewEvent(outcome === "succeeded" ? "adaptive.outcome" : "adaptive.hold", {
      resourceId: claim.id,
      correlationId: claim.executionId,
    }),
  );
  return outcome === "succeeded";
}
