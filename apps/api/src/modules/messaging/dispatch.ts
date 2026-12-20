import { randomUUID } from "node:crypto";
import type { MessagingPermit } from "@ocw/contracts";
import {
  messagingLinks as links,
  messagingMessages as messages,
  messagingOutbox as outbox,
  type Tx,
  messagingGenerations as turns,
} from "@ocw/db";
import { and, eq, gt, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { createPermissionService } from "../organization";
import { inboxAccess } from "./access";
import { changeThread } from "./contact-controls";
import { opaque, openRecord } from "./credentials";
import { liveDecision } from "./decision";
import { hasInbound, needsReview } from "./delivery-review";
import { type DeliveryResult, evidenceKey, finishDelivery } from "./delivery-status";
import { lockThread } from "./handoff";
import { canSend } from "./inbox";
import { addressBinding } from "./ingress";
import { type Lease, liveLease } from "./leases";
import { type Delivery, deliveryDigest } from "./outbox";

export type Permit = MessagingPermit;
type Ready = { submit: (permit: Permit) => Promise<DeliveryResult> };
export type Transport = { prepare: (lease: Lease, outboxId: string) => Promise<Ready | null> };
type Pending = { organizationId: string; outboxId: string };
async function current(tx: Tx, id: string) {
  const [row] = await tx
    .select()
    .from(outbox)
    .where(and(eq(outbox.id, id), eq(outbox.state, "queued")));
  if (!row || (row.retryAt && Date.parse(row.retryAt) > Date.now())) return null;
  return row;
}
async function issuePermit(tx: Tx, core: Core, lease: Lease, out: Delivery) {
  const { l, t } = await lockThread(tx, out.threadId);
  const row = await current(tx, out.id);
  if (!row) return null;
  const cancel = async () => {
    await tx.update(outbox).set({ state: "cancelled" }).where(eq(outbox.id, out.id));
    if (t.disclosureId === out.id) await changeThread(tx, t, { disclosureId: null });
    await core.audit.record(tx, {
      action: "messaging.delivery_cancelled",
      resourceType: "messaging_delivery",
      resourceId: out.id,
    });
    return null;
  };
  if (
    !liveLease(l, lease) ||
    l.epoch !== row.epoch ||
    l.revision !== row.policyRevision ||
    t.revision !== row.assignment ||
    !t.addressId ||
    !canSend(l, t) ||
    (await needsReview(tx, t))
  )
    return cancel();
  const [message] = await tx
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.id, row.messageId),
        eq(messages.threadId, t.id),
        gt(messages.expiresAt, sql`clock_timestamp()`),
      ),
    )
    .for("update");
  if (!message?.body || deliveryDigest(core, l, t, message.body) !== row.digest) return cancel();
  if (!(await hasInbound(tx, t))) return cancel();
  const perms = createPermissionService(core);
  if (row.humanId) {
    if (t.assignee !== row.humanId || !(await inboxAccess(tx, perms, l.id, row.humanId, true)))
      return cancel();
  } else if (row.generationId) {
    const [g] = await tx.select().from(turns).where(eq(turns.id, row.generationId)).for("update");
    if (
      g?.state !== "settled" ||
      !(await liveDecision(tx, { core, perms }, l, t, g)) ||
      (!t.disclosed && t.disclosureId !== row.id)
    )
      return cancel();
  } else return cancel();
  const peer = await openRecord(tx, core, addressBinding(l, t), t.addressId);
  const providerId = opaque(core, "outbound-id", l.id, t.id, out.id).slice(0, 32).toUpperCase();
  const attemptId = randomUUID();
  const expiresAt = Math.min(
    Date.now() + 3000,
    Date.parse(l.leaseUntil ?? ""),
    Date.parse(message.expiresAt),
  );
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return cancel();
  const [attempt] = await tx
    .update(outbox)
    .set({
      attemptId,
      attemptedAt: sql`clock_timestamp()`,
      state: "attempting",
      attempts: row.attempts + 1,
      retryAt: null,
      providerKey: l.provider === "whatsapp" ? evidenceKey(core, l, t, providerId) : null,
    })
    .where(and(eq(outbox.id, out.id), eq(outbox.state, "queued")))
    .returning();
  if (!attempt) return null;
  await core.audit.record(tx, {
    action: "messaging.delivery_attempt",
    resourceType: "messaging_delivery",
    resourceId: out.id,
  });
  return {
    attempt,
    permit: {
      outboxId: out.id,
      attemptId,
      providerId,
      expiresAt,
      peer,
      text: message.body,
      linkId: l.id,
      epoch: l.epoch,
      digest: attempt.digest,
    },
  };
}
export async function deliverOutbox(
  core: Core,
  data: Pending,
  transport: Transport | ((provider: "whatsapp" | "telegram") => Transport | null),
) {
  const ctx = { organizationId: data.organizationId, userId: null };
  const pending = await core.db.withTenant(ctx, async (tx) => {
    const row = await current(tx, data.outboxId);
    if (!row) return null;
    const [l] = await tx.select().from(links).where(eq(links.id, row.linkId));
    if (!l?.writer || !l.drained || l.status !== "connected") return null;
    return {
      lease: { organizationId: l.organizationId, linkId: l.id, writer: l.writer, epoch: l.epoch },
      provider: l.provider,
      row,
    };
  });
  if (!pending) return;
  const { lease, provider, row } = pending;
  const port = typeof transport === "function" ? transport(provider) : transport;
  const ready = await port?.prepare(lease, row.id);
  if (!ready) return;
  // All network preparation, including offline drains, has finished. No I/O inside the permit transaction.
  const issued = await core.db.withTenant(ctx, (tx) => issuePermit(tx, core, lease, row));
  if (!issued) return;
  let result: DeliveryResult;
  try {
    result = Date.now() < issued.permit.expiresAt ? await ready.submit(issued.permit) : { kind: "refused" };
  } catch {
    result = { kind: "unknown" };
  }
  await finishDelivery(core, issued.attempt, result);
}
