import {
  type PulseConfirmation,
  PulsePreview,
  type PulseReview,
  PulseSettings,
  PulseView,
} from "@ocw/contracts";
import {
  agents,
  pulseEnrollments as E,
  pulseLimits as L,
  backgroundOccurrences as Q,
  type Tx,
} from "@ocw/db";
import { and, count, eq, inArray, isNotNull, ne, sql } from "drizzle-orm";
import { backgroundRequest } from "../../lib/background-request";
import { canonicalHash } from "../../lib/canonical-json";
import { conflict, notFound } from "../../lib/errors";
import { checkAutomationModel } from "../automation";
import { resolvePulseBound } from "../model-gateway";
import { type BackgroundDeps, requireOwner } from "./access";
import { auditPulse } from "./pulse-audit";
import { canSetPulseLimit, pulseBalance } from "./pulse-ledger";
import { pulseMeterHash, quotePulse } from "./pulse-quote";
import { pulseInstants } from "./pulse-window";

const stale = () =>
  conflict("The pulse or its shared limit changed. Review the current settings.", "pulse_changed");

async function pulseFacts(tx: Tx, deps: BackgroundDeps, agentId: string, now: Date) {
  const { organizationId, userId, bot } = await requireOwner(tx, deps, agentId, deps.req);
  const [enrollment] = await tx
    .select()
    .from(E)
    .where(and(eq(E.agentId, agentId), eq(E.userId, userId)));
  const [limit] = await tx.select().from(L).where(eq(L.userId, userId));
  const [other] = await tx
    .select({ n: count() })
    .from(E)
    .where(and(eq(E.userId, userId), eq(E.enabled, true), ne(E.agentId, agentId)));
  const requested = { provider: bot.modelProvider, modelId: bot.modelId };
  const model = (await checkAutomationModel(deps.core, tx, { agentId, model: requested })).ok
    ? requested
    : null;
  const quote = quotePulse(
    model ? resolvePulseBound(deps.core.env, model, now) : null,
    Number.MAX_SAFE_INTEGER,
    now,
  );
  const balance = await pulseBalance(tx, now);
  return {
    organizationId,
    userId,
    enrollment,
    limit,
    version: enrollment?.version ?? 0,
    limitVersion: limit?.version ?? 0,
    revision: quote.ok ? { price: quote.priceRevision, backend: quote.modelRevision } : null,
    facts: {
      model,
      balance,
      otherPulses: other?.n ?? 0,
      maximumMicros: quote.ok ? quote.maximumMicros : null,
    },
  };
}

export async function pulseView(tx: Tx, deps: BackgroundDeps, agentId: string, now: Date) {
  const { enrollment: e, version, limitVersion, facts } = await pulseFacts(tx, deps, agentId, now);
  const settings = e ? PulseSettings.parse({ ...e.settings, dailyMicros: facts.balance.dailyMicros }) : null;
  return PulseView.parse({
    ...facts,
    settings,
    enabled: e?.enabled ?? false,
    version,
    limitVersion,
    lastResult: e?.lastResult ?? null,
    lastCheckedAt: e?.lastCheckedAt ? new Date(e.lastCheckedAt).toISOString() : null,
    next: e?.enabled && settings ? pulseInstants(settings, now) : [],
  });
}

export async function previewPulse(
  tx: Tx,
  deps: BackgroundDeps,
  agentId: string,
  review: PulseReview,
  now: Date,
) {
  const { organizationId, userId, version, limitVersion, facts, revision } = await pulseFacts(
    tx,
    deps,
    agentId,
    now,
  );
  if (review.expectedVersion !== version || review.expectedLimitVersion !== limitVersion) throw stale();
  const settings = PulseSettings.parse({
    ...review.settings,
    days: [...review.settings.days].sort((a, b) => a - b),
  });
  const terms = {
    settings,
    expectedVersion: version,
    expectedLimitVersion: limitVersion,
    ...facts,
    next: pulseInstants(settings, now),
  };
  const actionHash = canonicalHash({ kind: "pulse", organizationId, userId, agentId, ...terms, revision });
  return PulsePreview.parse({ ...terms, actionHash });
}

export async function confirmPulse(
  tx: Tx,
  deps: BackgroundDeps,
  agentId: string,
  input: PulseConfirmation,
  now: Date,
) {
  const { core } = deps;
  const { organizationId, userId } = await requireOwner(tx, deps, agentId, deps.req);
  const request = await backgroundRequest(tx, input.requestId, "pulse", { agentId, ...input });
  if (request.previous) return pulseView(tx, deps, agentId, now);
  // The first two enrollments can race even when no limit row exists.
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`pulse:${organizationId}:${userId}`},0))`,
  );
  const [current] = await tx
    .select()
    .from(E)
    .where(and(eq(E.userId, userId), eq(E.agentId, agentId)))
    .for("update");
  const [limit] = await tx.select().from(L).where(eq(L.userId, userId)).for("update");
  if (input.expectedVersion !== (current?.version ?? 0)) throw stale();
  let nextLimit = limit?.version ?? 0;
  let updated: typeof E.$inferSelect | undefined;
  let sharedChange = false;
  if (input.action === "disable") {
    if (!current?.enabled) throw stale();
    [updated] = await tx
      .update(E)
      .set({ version: current.version + 1, enabled: false, nextDueAt: null, stoppedAt: now.toISOString() })
      .where(eq(E.id, current.id))
      .returning();
  } else {
    // Re-read the bot under lock before comparing the signed-off model.
    await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, agentId)).for("share");
    const preview = await previewPulse(tx, deps, agentId, input, now);
    if (input.actionHash !== preview.actionHash) throw stale();
    const { dailyMicros, ...settings } = preview.settings;
    sharedChange = limit?.dailyMicros !== dailyMicros;
    if (sharedChange) {
      if (!(await canSetPulseLimit(tx, now, dailyMicros)))
        throw conflict("The limit cannot be lower than today's charges and holds.", "pulse_balance");
      nextLimit++;
      if (limit) await tx.update(L).set({ version: nextLimit, dailyMicros }).where(eq(L.userId, userId));
      else await tx.insert(L).values({ organizationId, userId, dailyMicros });
    }
    const nextDueAt = preview.next[0];
    if (!nextDueAt) throw stale();
    const bound = preview.model && resolvePulseBound(core.env, preview.model, now);
    const values = {
      enabled: true,
      stoppedAt: null,
      settings,
      nextDueAt,
      meterHash: bound ? pulseMeterHash(bound) : null,
      version: input.expectedVersion + 1,
    };
    [updated] = current
      ? await tx.update(E).set(values).where(eq(E.id, current.id)).returning()
      : await tx
          .insert(E)
          .values({ organizationId, userId, agentId, ...values })
          .returning();
  }
  if (!updated) throw notFound();
  // Existing admissions keep their original holds and have no authority to
  // schedule more work. The worker rechecks both revisions at each boundary.
  await tx
    .update(Q)
    .set({ state: "cancelled", finishedAt: now.toISOString(), outcome: "interrupted" })
    .where(
      and(
        eq(Q.userId, userId),
        sharedChange ? isNotNull(Q.pulseId) : eq(Q.pulseId, updated.id),
        inArray(Q.state, ["queued", "claimed"]),
      ),
    );
  await request.save(updated.id);
  await auditPulse(tx, core, agentId, {
    action: input.action,
    id: updated.id,
    version: updated.version,
    limitVersion: nextLimit,
  });
  return pulseView(tx, deps, agentId, now);
}
