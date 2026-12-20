import { messagingAliases as aliases, messagingOutbox as outbox, type Tx } from "@ocw/db";
import { and, eq, inArray } from "drizzle-orm";
import type { Core } from "../../core";
import { changeLink } from "./accounts";
import { changeThread } from "./contact-controls";
import { opaque } from "./credentials";
import { lockThread } from "./handoff";
import { invalidate } from "./invalidate";
import { fence, type Lease, type Link, lockLease } from "./leases";
import { type Delivery, enqueueDelivery } from "./outbox";
import type { Thread } from "./routing";

export type DeliveryResult =
  | { kind: "submitted"; providerId: string }
  | { kind: "refused" | "invalid" | "unknown" }
  | { kind: "throttled"; retryAfter: number };
export const evidenceKey = (core: Core, l: Link, t: Thread, id: string) =>
  opaque(core, "provider-message", l.id, t.id, id);
async function disclosure(tx: Tx, t: Thread, out: Delivery, confirmed: boolean) {
  if (out.id === t.disclosureId) await changeThread(tx, t, { disclosed: confirmed, disclosureId: null });
}
export async function finishDelivery(core: Core, attempt: Delivery, result: DeliveryResult) {
  await core.db.withTenant({ organizationId: attempt.organizationId, userId: null }, async (tx) => {
    const { l, t } = await lockThread(tx, attempt.threadId);
    const [row] = await tx.select().from(outbox).where(eq(outbox.id, attempt.id)).for("update");
    if (!row || row.attemptId !== attempt.attemptId || row.state !== "attempting") return;
    if (
      result.kind === "throttled" &&
      Number.isSafeInteger(result.retryAfter) &&
      result.retryAfter > 0 &&
      result.retryAfter <= 3600 &&
      row.attempts < 3 &&
      row.epoch === l.epoch &&
      l.revision === row.policyRevision &&
      row.assignment === t.revision &&
      !t.suppressed &&
      l.enabled
    ) {
      const retryAt = new Date(Date.now() + Math.max(result.retryAfter, 2 ** row.attempts) * 1000);
      await tx
        .update(outbox)
        .set({ state: "queued", retryAt: retryAt.toISOString(), attemptId: null, attemptedAt: null })
        .where(eq(outbox.id, row.id));
      await enqueueDelivery(tx, core, row, retryAt);
      await core.audit.record(tx, {
        action: "messaging.delivery_deferred",
        resourceType: "messaging_delivery",
        resourceId: row.id,
      });
      return;
    }
    const key = result.kind === "submitted" ? evidenceKey(core, l, t, result.providerId) : row.providerKey;
    const state =
      result.kind === "submitted" && (!row.providerKey || key === row.providerKey)
        ? "submitted"
        : result.kind === "unknown" || result.kind === "submitted"
          ? "unknown"
          : "failed";
    await tx
      .update(outbox)
      .set({ state, providerKey: state === "submitted" ? key : row.providerKey })
      .where(eq(outbox.id, row.id));
    if (state !== "unknown") await disclosure(tx, t, row, state === "submitted");
    else if (!t.suppressed && !t.assignee) await changeThread(tx, t, { waiting: true, reason: "unknown" });
    if (result.kind === "invalid" && l.epoch === row.epoch) {
      await invalidate(tx, core, l.id);
      await changeLink(tx, l, {
        ...fence(l),
        status: "attention",
        reason: "invalid_token",
        automatic: false,
        revision: l.revision + 1,
      });
    }
    await core.audit.record(tx, {
      action: `messaging.delivery_${state}`,
      resourceType: "messaging_delivery",
      resourceId: row.id,
    });
  });
}
export async function recordDelivery(core: Core, lease: Lease, peer: string, providerId: string) {
  await core.db.withTenant(lease, async (tx) => {
    const l = await lockLease(tx, lease);
    if (l.provider !== "whatsapp" || !providerId || providerId.length > 128) return;
    const handle = (peer.endsWith("@lid") ? "l" : "p") + opaque(core, "peer", l.organizationId, l.id, peer);
    const [ref] = await tx
      .select()
      .from(aliases)
      .where(and(eq(aliases.linkId, l.id), eq(aliases.handle, handle)));
    if (!ref) return;
    const { t } = await lockThread(tx, ref.threadId);
    if (t.disputed) return;
    const [out] = await tx
      .update(outbox)
      .set({ state: "delivered" })
      .where(
        and(
          eq(outbox.threadId, t.id),
          eq(outbox.linkId, l.id),
          eq(outbox.providerKey, evidenceKey(core, l, t, providerId)),
          inArray(outbox.state, ["attempting", "submitted", "unknown"]),
        ),
      )
      .returning();
    if (!out) return;
    await disclosure(tx, t, out, true);
    await core.audit.record(tx, {
      action: "messaging.delivery_delivered",
      resourceType: "messaging_delivery",
      resourceId: out.id,
    });
  });
}
