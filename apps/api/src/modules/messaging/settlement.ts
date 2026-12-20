import {
  messagingUsage as charges,
  messagingDays as days,
  messagingGenerations as generations,
  type Tx,
} from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { notFound } from "../../lib/errors";
import { costOf, ExternalQuote, type ExternalUsage } from "../model-gateway";
import { changeLink } from "./accounts";
import { dayWhere, type Generation } from "./budget";
import { lockThread } from "./handoff";
import { invalidate } from "./invalidate";
import type { Lease, Link } from "./leases";
import type { Thread } from "./routing";

export async function lockGeneration(tx: Tx, id: string) {
  const [ref] = await tx
    .select({ threadId: generations.threadId })
    .from(generations)
    .where(eq(generations.id, id));
  if (!ref) throw notFound();
  const { l, t } = await lockThread(tx, ref.threadId);
  const [g] = await tx.select().from(generations).where(eq(generations.id, id)).for("update");
  if (!g || g.linkId !== l.id || g.threadId !== t.id) throw notFound();
  return { l, t, g };
}
export async function reconcile(
  tx: Tx,
  core: Core,
  l: Link,
  t: Thread,
  g: Generation,
  usage: ExternalUsage | null,
) {
  if (!g.attemptedAt || g.state === "released") return false;
  if (g.state === "settled") return true;
  const { tariff } = ExternalQuote.parse(g.quote);
  const valid =
    usage &&
    [usage.input, usage.output, usage.reasoning].every(
      (n) => Number.isSafeInteger(n) && n >= 0 && n <= 2147483647,
    );
  const amount = valid && usage ? costOf(tariff, usage) : null;
  let safe = false;
  if (usage && amount !== null && Number.isSafeInteger(amount)) {
    safe =
      amount <= g.maximum &&
      usage.input <= tariff.maxInput &&
      usage.output <= tariff.maxOutput &&
      usage.reasoning <= tariff.maxReasoning;
    await tx.insert(charges).values({
      organizationId: l.organizationId,
      linkId: l.id,
      threadId: t.id,
      generationId: g.id,
      microEur: amount,
      ...usage,
    });
    for (const id of [t.id, null])
      await tx
        .update(days)
        .set({ held: sql`held-${g.maximum}`, spent: sql`spent+${amount}` })
        .where(dayWhere(l.id, g.localDay, id));
    await tx.update(generations).set({ state: "settled" }).where(eq(generations.id, g.id));
  } else {
    await tx
      .update(generations)
      .set({ state: "unknown", stoppedAt: sql`coalesce(stopped_at,now())` })
      .where(eq(generations.id, g.id));
  }
  if (!safe) {
    await invalidate(tx, core, l.id);
    await changeLink(tx, l, { automatic: false, reason: "billing_review", revision: l.revision + 1 });
  }
  await core.audit.record(tx, {
    action: safe ? "messaging.charge_recorded" : "messaging.billing_review",
    resourceType: "messaging_generation",
    resourceId: g.id,
    agentId: g.agentId,
  });
  return safe;
}
// Trusted receipts remain billable after an epoch change or a handoff.
export function settleGeneration(core: Core, lease: Lease, id: string, usage: ExternalUsage | null) {
  return core.db.withTenant(lease, async (tx) => {
    const { l, t, g } = await lockGeneration(tx, id);
    if (l.id !== lease.linkId || g.epoch !== lease.epoch) throw notFound();
    return reconcile(tx, core, l, t, g, usage);
  });
}
