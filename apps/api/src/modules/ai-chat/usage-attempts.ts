import {
  type AttemptKey,
  declaredPrice,
  EventTypes,
  estimateCostMicros,
  Id,
  InvocationEvidence,
  ModelId,
  ModelProviderKind,
} from "@ocw/contracts";
import { aiUsageRecords, usageAttempts as attempts, type Tx, tenantOf } from "@ocw/db";
import { and, eq, inArray, lt, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import { conflict, notFound } from "../../lib/errors";
import type { NoticeWriter } from "../../lib/notices";
import { utcDay } from "../bot-capabilities";
import { modelFactsOf } from "../provider-models";
import type { RealtimeService } from "../realtime";
import { asRequester } from "./requester";
import { addToToday } from "./usage";

export type AttemptProducer = typeof attempts.$inferSelect.producer;
export type BilledModel = {
  backend: "org_key" | "chatgpt_plan" | "mock" | "pool_claude" | "pool_chatgpt" | "self_hosted" | "runtime";
  provider: string;
  modelId: string;
};
export type AttemptInput = {
  /** Minted by the dispatching service. No public route takes this input. */
  producer: AttemptProducer;
  executionKey: string;
  ordinal: number;
  grantId: string;
  model: BilledModel;
  /** Opaque, server-correlated retries. No text-derived identifiers. */
  requestKey?: string | undefined;
  /** Admission time of the actual request, never the later settlement. */
  at?: Date | undefined;
};
export type PreparedAttempt = AttemptKey & { created: boolean; ordinal: number };
type UsageEvents = Pick<RealtimeService, "appendEvent">;
export type AttemptLinks = {
  usageEvents?: UsageEvents;
  conversationId?: string | undefined;
  messageId?: string | null | undefined;
  workSessionId?: string | undefined;
  poolAccountId?: string | null | undefined;
  providerModelId?: string | null | undefined;
  notices?: NoticeWriter | undefined;
};
const invalid = () => conflict("This attempt is not available", "attempt_conflict");
async function ownerOf(tx: Tx) {
  const { organizationId } = tenantOf(tx);
  // The same transaction-local payer RLS sees, also in the queue arbiter's scoped participant view.
  const userId = (
    await tx.execute<{ id: string }>(sql`select nullif(current_setting('app.user_id',true),'') as id`)
  ).rows[0]?.id;
  if (!userId) throw notFound("Attempt not found");
  return { organizationId, ownerUserId: Id.parse(userId) };
}

/**
 * One row per observed call, created only after an owning service authorizes this payer.
 * Product requests reserve their own quota with consumeGeneration once before inference,
 * independently of SDK tool steps and generating retries. No amount is reserved twice.
 */
export async function prepareAttempt(tx: Tx, input: AttemptInput): Promise<PreparedAttempt> {
  const owner = await ownerOf(tx);
  const { producer, executionKey, ordinal, grantId, requestKey, model } = input;
  Id.parse(executionKey);
  Id.parse(grantId);
  if (requestKey) Id.parse(requestKey);
  z.number().int().min(1).max(1_000_000).parse(ordinal);
  ModelId.parse(model.modelId);
  if (!/^[a-z0-9][a-z0-9_.-]{0,79}$/iu.test(model.provider)) throw invalid();
  const now = input.at ?? new Date();
  const [saved] = await tx
    .insert(attempts)
    .values({
      ...owner,
      producer,
      executionKey,
      ordinal,
      grantId,
      requestKey: requestKey ?? null,
      backend: model.backend,
      provider: model.provider,
      modelId: model.modelId,
      policyDay: utcDay(now),
      createdAt: now.toISOString(),
    })
    .onConflictDoNothing()
    .returning({ id: attempts.id });
  if (saved) return { ...saved, grantId, ordinal, created: true };
  const [existing] = await tx
    .select()
    .from(attempts)
    .where(
      and(
        eq(attempts.organizationId, owner.organizationId),
        eq(attempts.ownerUserId, owner.ownerUserId),
        eq(attempts.producer, producer),
        eq(attempts.executionKey, executionKey),
        or(eq(attempts.ordinal, ordinal), requestKey ? eq(attempts.requestKey, requestKey) : undefined),
      ),
    )
    .limit(1);
  if (
    !existing ||
    existing.grantId !== grantId ||
    existing.ordinal !== ordinal ||
    existing.requestKey !== (requestKey ?? null) ||
    existing.backend !== model.backend ||
    existing.provider !== model.provider ||
    existing.modelId !== model.modelId
  )
    throw invalid();
  return { id: existing.id, grantId, ordinal, created: false };
}
function byKey(tx: Tx, key: AttemptKey) {
  return and(
    eq(attempts.organizationId, tenantOf(tx).organizationId),
    eq(attempts.ownerUserId, sql`nullif(current_setting('app.user_id',true),'')::uuid`),
    eq(attempts.id, key.id),
    eq(attempts.grantId, key.grantId),
  );
}
async function transition(
  tx: Tx,
  key: AttemptKey,
  from: "reserved" | "dispatched",
  state: "dispatched" | "cancelled" | "in_doubt",
) {
  const rows = await tx
    .update(attempts)
    .set({ state })
    .where(and(byKey(tx, key), eq(attempts.state, from)))
    .returning({ id: attempts.id });
  return rows.length === 1;
}
/** Only the transaction returning true may start a call, after commit. */
export const dispatchAttempt = (tx: Tx, key: AttemptKey) => transition(tx, key, "reserved", "dispatched");
export const cancelAttempt = (tx: Tx, key: AttemptKey) => transition(tx, key, "reserved", "cancelled");
/** Confirmed provider refusal before generation. Different from an ambiguous transport failure. */
export const rejectAttempt = (tx: Tx, key: AttemptKey) => transition(tx, key, "dispatched", "cancelled");
export const doubtAttempt = (tx: Tx, key: AttemptKey) => transition(tx, key, "dispatched", "in_doubt");

type Row = typeof attempts.$inferSelect;
async function price(tx: Tx, row: Row, e: InvocationEvidence) {
  if (e.coverage === "unavailable" || (row.backend !== "mock" && row.backend !== "org_key"))
    return { costMicrosUsd: null, priceRef: null };
  const provider = ModelProviderKind.parse(row.provider);
  const usage = {
    inputTokens: e.inputTokens,
    outputTokens: e.outputTokens,
    cachedInputTokens: e.cachedInputTokens ?? null,
  };
  const declared = declaredPrice(await modelFactsOf(tx, provider, row.modelId));
  return estimateCostMicros(row.backend, provider, row.modelId, usage, declared);
}
async function legacyKey(tx: Tx, row: Row, link: AttemptLinks) {
  const other = { kind: "invocation" as const, subjectId: row.id };
  if (row.producer === "private" || row.producer === "meeting_minutes" || row.producer === "meeting_brief")
    return other;
  if (row.ordinal > 1) {
    const [earlier] = await tx
      .select({ id: attempts.id })
      .from(attempts)
      .where(
        and(
          eq(attempts.producer, row.producer),
          eq(attempts.executionKey, row.executionKey),
          lt(attempts.ordinal, row.ordinal),
          ne(attempts.state, "cancelled"),
        ),
      )
      .limit(1);
    if (earlier) {
      // An extra upstream request keeps its own invocation key. Its session is
      // still known at settlement, even if the prompt is later re-dispatched.
      return row.producer === "work_zone" ? { ...other, workSessionId: Id.parse(link.workSessionId) } : other;
    }
  }
  if (row.producer === "chat" || row.producer === "title")
    return {
      kind: row.producer,
      generationId: row.executionKey,
      conversationId: Id.parse(link.conversationId),
      messageId: link.messageId ?? null,
    };
  if (row.producer === "agent_turn")
    return { kind: row.producer, subjectId: row.executionKey, conversationId: Id.parse(link.conversationId) };
  if (row.producer === "work_zone")
    return {
      kind: row.producer,
      subjectId: row.executionKey,
      workSessionId: Id.parse(link.workSessionId),
      poolAccountId: link.poolAccountId ?? null,
    };
  // ADR-0114: a utility call on the subscription pool keeps the account it ran on (an id).
  if (row.backend === "pool_chatgpt" && link.poolAccountId)
    return { kind: row.producer, subjectId: row.executionKey, poolAccountId: link.poolAccountId };
  return { kind: row.producer, subjectId: row.executionKey };
}

/** Settlement, legacy key, counter update and crossing are one atomic commit. An ambiguous call stays
 * in doubt until its own authenticated numeric receipt arrives. Replaying it never increments a counter.
 */
export async function settleAttempt(
  tx: Tx,
  key: AttemptKey,
  evidence: InvocationEvidence,
  link: AttemptLinks = {},
) {
  const e = InvocationEvidence.parse(evidence);
  const [row] = await tx
    .select()
    .from(attempts)
    .where(and(byKey(tx, key), inArray(attempts.state, ["dispatched", "in_doubt", "settled"])))
    .for("update");
  if (!row) throw invalid();
  const counts =
    e.coverage === "unavailable"
      ? { inputTokens: 0, outputTokens: 0, cachedInputTokens: null, reasoningTokens: null }
      : {
          inputTokens: e.inputTokens,
          outputTokens: e.outputTokens,
          cachedInputTokens: e.cachedInputTokens ?? null,
          reasoningTokens: e.reasoningTokens ?? null,
        };
  if (row.ledgerId) {
    const [previous] = await tx
      .select()
      .from(aiUsageRecords)
      .where(and(eq(aiUsageRecords.id, row.ledgerId), eq(aiUsageRecords.requesterUserId, row.ownerUserId)));
    if (
      !previous ||
      row.coverage !== e.coverage ||
      previous.inputTokens !== counts.inputTokens ||
      previous.outputTokens !== counts.outputTokens ||
      previous.cachedInputTokens !== counts.cachedInputTokens ||
      previous.reasoningTokens !== counts.reasoningTokens
    )
      throw invalid();
    return previous;
  }
  const legacy = await legacyKey(tx, row, link);
  const [receipt] = await tx
    .insert(aiUsageRecords)
    .values({
      organizationId: row.organizationId,
      requesterUserId: row.ownerUserId,
      backend: row.backend,
      provider: row.provider,
      // The provider may resolve a CLI alias to a concrete model. Only the proxy supplies this
      // value, never the daemon or client. The grant still retains its original selected alias.
      modelId:
        row.producer === "work_zone" &&
        (row.backend === "pool_chatgpt" || row.backend === "pool_claude") &&
        link.providerModelId
          ? ModelId.parse(link.providerModelId)
          : row.modelId,
      ...legacy,
      ...counts,
      ...(await price(tx, row, e)),
      createdAt: row.createdAt,
      estimated: e.coverage === "estimated" || e.coverage === "unavailable" || e.coverage === "partial",
    })
    .onConflictDoNothing()
    .returning();
  if (!receipt) throw invalid();
  await tx
    .update(attempts)
    .set({ state: "settled", settledAt: sql`now()`, ledgerId: receipt.id, coverage: e.coverage })
    .where(byKey(tx, key));
  if (row.backend === "org_key" || row.backend === "chatgpt_plan" || row.backend === "mock") {
    await addToToday(
      tx,
      {
        userId: row.ownerUserId,
        at: new Date(`${row.policyDay}T00:00:00Z`),
        backend: row.backend,
        notices: link.notices,
        private: row.producer === "private",
      },
      receipt,
    );
  }
  // The attempt lock and the early return for an existing ledger row make
  // this an exactly-once signal. The stream contains no payer or numbers.
  // Each current reader gets a fresh, individually scoped session view.
  if (row.producer === "work_zone" && receipt.workSessionId && link.usageEvents) {
    const sessionId = receipt.workSessionId;
    await link.usageEvents.appendEvent(tx, `ws:${sessionId}`, EventTypes.workSessionUsageChanged, {
      sessionId,
    });
  }
  return receipt;
}
/** /done holds the agent turn lock in its user-less bookkeeping transaction.
 * It can mark a missing reply in doubt but can neither settle it nor read another person's totals.
 */
export async function closeAgentAttempts(tx: Tx, eventId: string, userId: string): Promise<boolean> {
  const scope = and(
    eq(attempts.producer, "agent_turn"),
    eq(attempts.executionKey, eventId),
    eq(attempts.ownerUserId, userId),
  );
  return asRequester(tx, userId, async () => {
    await tx
      .update(attempts)
      .set({ state: "in_doubt" })
      .where(and(scope, eq(attempts.state, "dispatched")));
    const [row] = await tx.select({ id: attempts.id }).from(attempts).where(scope).limit(1);
    return !!row;
  });
}

type RuntimeGrant = NonNullable<typeof import("@ocw/db").workPrompts.$inferSelect.executionGrant>;
/** Invoked in the arbiter's existing dispatch transaction after authorTurn has authorized the
 * actual author (including the sponsor of a bot prompt). Proxied work never uses these slots.
 */
export async function reserveRuntimeTotal(tx: Tx, g: RuntimeGrant) {
  if (g.authority !== "direct" || g.organizationId !== tenantOf(tx).organizationId) throw invalid();
  await asRequester(tx, g.payerId, async () => {
    const key = await prepareAttempt(tx, {
      producer: "work_zone",
      executionKey: g.id,
      grantId: g.id,
      ordinal: 1,
      requestKey: g.id,
      model: {
        provider: g.runtime === "codex" ? "openai" : "anthropic",
        backend: "runtime",
        modelId: g.model,
      },
    });
    if (!(await dispatchAttempt(tx, key))) throw invalid();
  });
}
export async function settleRuntimeTotal(
  tx: Tx,
  g: RuntimeGrant,
  e: InvocationEvidence,
  usageEvents: UsageEvents,
) {
  if (g.authority !== "direct" || g.organizationId !== tenantOf(tx).organizationId) throw invalid();
  await asRequester(tx, g.payerId, async () => {
    const [a] = await tx
      .select()
      .from(attempts)
      .where(
        and(
          eq(attempts.producer, "work_zone"),
          eq(attempts.executionKey, g.id),
          eq(attempts.ownerUserId, g.payerId),
          eq(attempts.grantId, g.id),
          eq(attempts.ordinal, 1),
        ),
      );
    if (a?.backend !== "runtime" || a.modelId !== g.model) throw invalid();
    await settleAttempt(tx, a, e, { workSessionId: g.sessionId, usageEvents });
  });
}

/** Re-enter only the original payer's usage scope. Keep the stream actor neutral. */
export function settleProxyAttempt(
  tx: Tx,
  payerId: string,
  key: AttemptKey,
  evidence: InvocationEvidence,
  link: AttemptLinks & { workSessionId: string; usageEvents: UsageEvents },
) {
  return asRequester(tx, payerId, () => settleAttempt(tx, key, evidence, link));
}

/** Authenticated proxy scope only, in its original transaction after a fresh session resolution. */
export async function reserveProxyAttempt(tx: Tx, payerId: string, input: AttemptInput) {
  if (
    input.producer !== "work_zone" ||
    (input.model.backend !== "pool_claude" && input.model.backend !== "pool_chatgpt")
  )
    throw invalid();
  return asRequester(tx, payerId, async () => {
    const key = await prepareAttempt(tx, input);
    if (!(await dispatchAttempt(tx, key))) throw invalid();
    return key;
  });
}
