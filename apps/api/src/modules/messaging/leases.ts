import { randomUUID } from "node:crypto";
import type { MessagingLease } from "@ocw/contracts";
import { messagingLinks, type Tx } from "@ocw/db";
import { eq } from "drizzle-orm";
import { conflict, notFound } from "../../lib/errors";
export type Link = typeof messagingLinks.$inferSelect;
export type Lease = MessagingLease;
export async function lockLink(tx: Tx, id: string) {
  const [link] = await tx.select().from(messagingLinks).where(eq(messagingLinks.id, id)).for("update");
  if (!link) throw notFound();
  return link;
}
export function liveLease(link: Link, lease: Lease, now = Date.now()) {
  return (
    link.organizationId === lease.organizationId &&
    link.id === lease.linkId &&
    link.epoch === lease.epoch &&
    link.writer === lease.writer &&
    !!link.leaseUntil &&
    Date.parse(link.leaseUntil) > now &&
    (link.status === "pairing" || link.status === "syncing" || link.status === "connected")
  );
}
export async function lockLease(tx: Tx, lease: Lease) {
  const link = await lockLink(tx, lease.linkId);
  if (!liveLease(link, lease)) throw conflict("The connection changed", "stale_lease");
  return link;
}
export function fence(l: Link) {
  return { epoch: l.epoch + 1, writer: null, leaseUntil: null, enabled: false, drained: false };
}
export async function acquireLease(
  tx: Tx,
  l: Link,
  status: "pairing" | "syncing",
  ttl = 90000,
): Promise<Lease> {
  if (l.writer) throw conflict("A connection is still active", "writer_busy");
  const lease = { organizationId: l.organizationId, linkId: l.id, epoch: l.epoch + 1, writer: randomUUID() };
  await tx
    .update(messagingLinks)
    .set({
      status,
      epoch: lease.epoch,
      writer: lease.writer,
      leaseUntil: new Date(Date.now() + ttl).toISOString(),
      enabled: false,
      drained: false,
      reason: null,
    })
    .where(eq(messagingLinks.id, l.id));
  return lease;
}
