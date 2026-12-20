import { composeNoticeTitle, type FollowUpTerms } from "@ocw/contracts";
import { followUps as F, type Tx, tenantOf } from "@ocw/db";
import { and, eq, inArray } from "drizzle-orm";
import { canonicalHash } from "../../lib/canonical-json";
import { HttpError } from "../../lib/errors";
import type { BackgroundDeps } from "./access";
import { advanceFollowUpClocks } from "./follow-up-clock";
import { type Agreement, followOwner } from "./follow-ups";

/** An approved reminder and a decision that coincide share a single delivery.
 * Notification clocks advance here, in the transaction that writes the notice. */
export async function followUpAttention(
  tx: Tx,
  deps: BackgroundDeps,
  row: Agreement,
  terms: FollowUpTerms,
  now: Date,
  attention?: string,
) {
  const { id, userId, agentId, revision, nextReminderAt } = row;
  const due = terms.actions.includes("remind") && nextReminderAt && new Date(nextReminderAt) <= now;
  if (!due && !attention) return;
  const slot = due ? new Date(nextReminderAt).toISOString() : canonicalHash({ attention });
  if (!deps.core.notices) throw new Error("Notices unavailable");
  await deps.core.notices.write(tx, {
    userId,
    agentId,
    kind: "follow_up.due",
    title: composeNoticeTitle("follow_up.due", {}),
    link: { kind: "follow_up", agentId, id },
    sourceRef: { type: "follow_up", id },
    dedupeKey: `follow-up:${id}:${revision}:${slot}`,
  });
  if (due) {
    const next = advanceFollowUpClocks(terms, { nextReviewAt: null, nextReminderAt }, now);
    await tx.update(F).set({ nextReminderAt: next.nextReminderAt }).where(eq(F.id, id));
  }
}

/** Never hand a stored notice link to a former owner. The notice has no
 * source labels, and the destination itself rechecks each piece of evidence. */
export async function followUpLinks(tx: Tx, deps: BackgroundDeps, ids: string[]) {
  const { userId } = tenantOf(tx);
  const links = new Map<string, string>();
  if (!ids.length || !userId) return links;
  const rows = await tx
    .select({ id: F.id, agentId: F.agentId, conversationId: F.conversationId })
    .from(F)
    .where(and(eq(F.userId, userId), inArray(F.id, ids)));
  const owners = new Map<string, boolean>();
  for (const row of rows) {
    const key = `${row.agentId}/${row.conversationId}`;
    if (!owners.has(key)) {
      try {
        await followOwner(tx, deps, row.agentId, row.conversationId);
        owners.set(key, true);
      } catch (error) {
        if (!(error instanceof HttpError && [403, 404].includes(error.statusCode))) throw error;
        owners.set(key, false);
      }
    }
    if (owners.get(key)) links.set(row.id, row.agentId);
  }
  return links;
}
