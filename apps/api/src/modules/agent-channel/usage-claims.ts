import { randomUUID } from "node:crypto";
import type { AgentUsageClaim, AgentUsageReceipt } from "@ocw/contracts";
import { agentTurns, usageAttempts as attempts, type Tx } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict, notFound } from "../../lib/errors";
import { dispatchAttempt, prepareAttempt, settleAttempt } from "../ai-chat";
import type { CellPrincipal } from "./auth";
import { type AgentTurnRow, auditUnknownTurn } from "./claim";
import { turnModel, usageBackend } from "./turn-usage";

const unavailable = () => conflict("This call is no longer available", "attempt_conflict");
const missing = () => notFound("Turn not found", "unknown_turn");
async function withTurn<T>(
  core: Core,
  cell: CellPrincipal,
  eventId: string,
  agentId: string,
  fn: (tx: Tx, turn: AgentTurnRow) => Promise<T>,
) {
  const { organizationId } = cell;
  const userId = await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const [row] = await tx
      .select({ userId: agentTurns.userId })
      .from(agentTurns)
      .where(and(eq(agentTurns.eventId, eventId), eq(agentTurns.agentId, agentId)));
    if (!row)
      await auditUnknownTurn(tx, core, {
        cell,
        tool: "turn.usage",
        reason: "unknown_turn",
        metadata: { eventId, agentId },
      });
    return row?.userId;
  });
  if (!userId) throw missing();
  return core.db.withTenant({ organizationId, userId }, async (tx) => {
    // The same row lock orders Stop, /done, counter delivery and allocation.
    const [turn] = await tx
      .select()
      .from(agentTurns)
      .where(
        and(eq(agentTurns.eventId, eventId), eq(agentTurns.userId, userId), eq(agentTurns.agentId, agentId)),
      )
      .for("update");
    if (!turn) throw missing();
    return fn(tx, turn);
  });
}
const byTurn = (turn: AgentTurnRow) =>
  and(
    eq(attempts.producer, "agent_turn"),
    eq(attempts.executionKey, turn.eventId),
    eq(attempts.ownerUserId, turn.userId),
  );

/** This is a capability of the authenticated cell, never a client-selected charging mode.
 * Unpaired legacy hooks continue to send a turn aggregate. No grant starts an inference.
 */
export function claimTurnUsage(core: Core, cell: CellPrincipal, eventId: string, claim: AgentUsageClaim) {
  return withTurn(core, cell, eventId, claim.agentId, async (tx, turn) => {
    if (turn.stoppedAt || turn.doneAt || !turn.modelRef || turn.modelRef !== claim.modelRef)
      throw unavailable();
    const model = await turnModel(tx, turn);
    if (!model) throw unavailable();
    const prior = await tx.select().from(attempts).where(byTurn(turn)).orderBy(attempts.ordinal).limit(128);
    const existing = prior[claim.ordinal - 1];
    if (existing) {
      if (
        existing.requestKey !== claim.requestKey ||
        existing.modelId !== model.modelId ||
        existing.provider !== model.provider ||
        existing.state !== "dispatched"
      )
        throw unavailable();
      return { id: existing.id, grantId: existing.grantId };
    }
    if (prior.length + 1 !== claim.ordinal) throw unavailable();
    const key = await prepareAttempt(tx, {
      producer: "agent_turn",
      executionKey: eventId,
      ordinal: claim.ordinal,
      grantId: randomUUID(),
      requestKey: claim.requestKey,
      model: { ...model, backend: await usageBackend(tx, model.provider) },
    });
    if (!(await dispatchAttempt(tx, key))) throw unavailable();
    return { id: key.id, grantId: key.grantId };
  });
}

/** Numeric reconciliation only. A stopped event can never claim, emit a message or resume. */
export function deliverTurnUsage(
  core: Core,
  cell: CellPrincipal,
  eventId: string,
  agentId: string,
  receipts: readonly AgentUsageReceipt[],
) {
  return withTurn(core, cell, eventId, agentId, async (tx, turn) => {
    const rows = await tx.select().from(attempts).where(byTurn(turn)).orderBy(attempts.ordinal).limit(128);
    for (const r of receipts) {
      const a = rows[r.ordinal - 1];
      if (
        !a ||
        a.id !== r.id ||
        a.requestKey !== r.requestKey ||
        a.grantId !== r.grantId ||
        a.ordinal !== r.ordinal ||
        turn.modelRef !== `${a.provider}/${a.modelId}`
      )
        throw unavailable();
      await settleAttempt(tx, r, r.evidence, { conversationId: turn.conversationId, notices: core.notices });
    }
  });
}
