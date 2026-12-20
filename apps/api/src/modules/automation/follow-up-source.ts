import { backgroundText, type SourceOption } from "@ocw/contracts";
import {
  automations as A,
  automationEvents as E,
  mailboxes as M,
  type Tx,
  tenantOf,
  webhookEndpoints as W,
} from "@ocw/db";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, or } from "drizzle-orm";
import { basicItemAccess } from "../keychain";
import type { PermissionService } from "../organization";
import { decideAccess } from "./budget";
import { mailHostAllowed } from "./imap";

export type FeedSource = { kind: "mail" | "webhook"; id: string };
/** A verified ingress row is usable only after the inbound policy and
 * destination checks have committed the post in the same organization. */
const posted = () =>
  and(eq(E.result, "accepted"), or(isNotNull(E.messageId), isNotNull(E.boardCardMessageId)));
export async function followUpEvent(tx: Tx, eventId: string): Promise<FeedSource | null> {
  const [event] = await tx
    .select({ kind: E.source, webhook: W.automationId, mail: M.automationId })
    .from(E)
    .leftJoin(W, and(eq(W.id, E.webhookEndpointId), isNull(W.deletedAt)))
    .leftJoin(M, eq(M.id, E.mailboxId))
    .where(and(eq(E.id, eventId), posted()));
  if (!event) return null;
  const id = event.kind === "mail" ? event.mail : event.webhook;
  return id ? { kind: event.kind, id } : null;
}
/** Feed ownership is necessary but insufficient. Repeat inbound authorization
 * including the target audience and the webhook grain, and require the current
 * verified transport. Never project an external ID, subject, sender or payload. */
export async function followUpFeed(
  tx: Tx,
  perms: PermissionService,
  source: FeedSource,
  eventId?: string,
  lock = false,
) {
  const { userId } = tenantOf(tx);
  if (!userId) return null;
  const query = tx
    .select()
    .from(A)
    .where(
      and(
        eq(A.id, source.id),
        eq(A.runAsUserId, userId),
        eq(A.createdBy, userId),
        eq(A.triggerKind, source.kind),
      ),
    );
  const [automation] = lock ? await query.for("share") : await query;
  if (!automation || !(await decideAccess(tx, perms, automation)).ok) return null;
  let link: ReturnType<typeof eq>;
  if (source.kind === "webhook") {
    const endpoint = tx
      .select({ id: W.id })
      .from(W)
      .where(and(eq(W.automationId, automation.id), isNull(W.deletedAt), isNotNull(W.secretId)));
    const [current] = lock ? await endpoint.for("share") : await endpoint;
    if (!current) return null;
    link = eq(E.webhookEndpointId, current.id);
  } else {
    const mailbox = tx
      .select({ id: M.id, key: M.vaultItemId, host: M.host, port: M.port })
      .from(M)
      .where(
        and(
          eq(M.automationId, automation.id),
          eq(M.ownerUserId, userId),
          eq(M.status, "active"),
          isNotNull(M.lastPolledAt),
          isNotNull(M.uidValidity),
        ),
      );
    const [current] = lock ? await mailbox.for("share") : await mailbox;
    if (!current?.key) return null;
    const check = await basicItemAccess(tx, perms, { vaultItemId: current.key, userId });
    if (!check.ok || !mailHostAllowed(check.item.allowedHosts, current.host, current.port)) return null;
    link = eq(E.mailboxId, current.id);
  }
  const [event] = await tx
    .select({ id: E.id, receivedAt: E.receivedAt })
    .from(E)
    .where(and(link, eq(E.source, source.kind), posted(), eventId ? eq(E.id, eventId) : undefined))
    .orderBy(desc(E.receivedAt), desc(E.id))
    .limit(1);
  if (eventId && !event) return null;
  const label = backgroundText(200).safeParse(automation.name);
  return {
    id: automation.id,
    kind: source.kind,
    label: label.success ? label.data : "Inbound automation",
    event: event ? { id: event.id, receivedAt: new Date(event.receivedAt).toISOString() } : null,
  };
}
export async function followUpFeeds(
  tx: Tx,
  perms: PermissionService,
  limit: number,
  cursor?: string,
): Promise<SourceOption[]> {
  const { userId } = tenantOf(tx);
  if (!userId) return [];
  const out: SourceOption[] = [];
  let after = cursor;
  // Walk only the caller's own active automations. An invalid endpoint never
  // becomes a cursor, and a disabled entry cannot hide the next valid one.
  while (out.length < limit) {
    const batch = await tx
      .select({ id: A.id, kind: A.triggerKind })
      .from(A)
      .where(
        and(
          eq(A.runAsUserId, userId),
          eq(A.createdBy, userId),
          eq(A.status, "active"),
          inArray(A.triggerKind, ["mail", "webhook"]),
          after ? gt(A.id, after) : undefined,
        ),
      )
      .orderBy(asc(A.id))
      .limit(20);
    for (const r of batch) {
      after = r.id;
      if (r.kind !== "webhook" && r.kind !== "mail") continue;
      const source = await followUpFeed(tx, perms, { id: r.id, kind: r.kind });
      if (source) out.push({ kind: r.kind, id: r.id, label: source.label });
      if (out.length === limit) break;
    }
    if (batch.length < 20) break;
  }
  return out;
}
