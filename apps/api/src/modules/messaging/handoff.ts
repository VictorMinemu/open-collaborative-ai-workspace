import { IdParams, MessagingCommandResult, MessagingTransfer } from "@ocw/contracts";
import { messagingCommands as commands, type Tx, messagingThreads as threads } from "@ocw/db";
import { eq } from "drizzle-orm";
import { type App, authOf, tenant } from "../../core";
import { conflict, forbidden, notFound } from "../../lib/errors";
import { type Deps, inboxAccess, mayAssign, mayManageLink, userRoute } from "./access";
import { changeThread } from "./contact-controls";
import { opaque } from "./credentials";
import { needsReview } from "./delivery-review";
import { invalidate } from "./invalidate";
import { type Link, lockLink } from "./leases";
import { notifyAssignment } from "./notices";
import { resolvePublicProfile } from "./profile-access";
import type { Thread } from "./routing";

export async function lockThread(tx: Tx, id: string) {
  const [ref] = await tx.select({ linkId: threads.linkId }).from(threads).where(eq(threads.id, id));
  if (!ref) throw notFound();
  const l = await lockLink(tx, ref.linkId);
  const [t] = await tx.select().from(threads).where(eq(threads.id, id)).for("update");
  if (!t || t.linkId !== l.id) throw notFound();
  return { l, t };
}
export function checkRevision(t: Thread, expected: number) {
  if (t.revision !== expected) throw conflict("Already assigned or changed. Refresh the inbox.", "changed");
}
export async function takeCommand(
  tx: Tx,
  d: Deps,
  t: Thread,
  userId: string,
  request: { expectedRevision: number; commandId: string },
  revision: number,
) {
  const { commandId } = request;
  const digest = opaque(d.core, "command", t.id, userId, JSON.stringify(request));
  const [claim] = await tx
    .insert(commands)
    .values({
      organizationId: t.organizationId,
      linkId: t.linkId,
      threadId: t.id,
      commandId,
      actorId: userId,
      digest,
      revision,
    })
    .onConflictDoNothing()
    .returning();
  if (claim) {
    checkRevision(t, request.expectedRevision);
    return null;
  }
  const [seen] = await tx.select().from(commands).where(eq(commands.commandId, commandId));
  if (!seen || seen.digest !== digest || seen.actorId !== userId || seen.threadId !== t.id)
    throw conflict("The command has changed.");
  return seen;
}
export async function transferThread(
  tx: Tx,
  d: Deps,
  l: Link,
  t: Thread,
  userId: string,
  request: MessagingTransfer,
) {
  const dispatch = await mayAssign(tx, d.perms, l.id, userId);
  const eligible = await inboxAccess(tx, d.perms, l.id, userId, true);
  const self = request.action === "claim" || request.action === "takeover";
  if (self ? !eligible : !dispatch && !(request.action === "release" && eligible && t.assignee === userId))
    throw forbidden();
  const prior = await takeCommand(tx, d, t, userId, request, t.revision + 1);
  if (prior) return { id: t.id, revision: prior.revision };
  const revision = t.revision + 1;
  let next: Thread;
  if (request.action === "release") {
    const id = request.profileId ?? t.profileId;
    if (
      t.suppressed ||
      t.disputed ||
      !id ||
      (await needsReview(tx, t)) ||
      !(await resolvePublicProfile(tx, d, l, id))
    )
      throw conflict("This conversation cannot return to automation.");
    if (id !== t.profileId && (!dispatch || !(await mayManageLink(tx, d.perms, l.id, userId))))
      throw forbidden();
    await invalidate(tx, d.core, l.id, t.id);
    next = await changeThread(tx, t, {
      assignee: null,
      revision,
      waiting: false,
      person: false,
      reason: null,
      fresh: false,
      profileId: id,
      route: id === t.profileId ? t.route : "transfer",
    });
  } else {
    const target = "userId" in request ? request.userId : userId;
    if (!(await inboxAccess(tx, d.perms, l.id, target, true))) throw forbidden();
    if (
      (request.action === "claim" && !t.waiting) ||
      (request.action === "takeover" && t.waiting) ||
      (request.action === "transfer" ? !t.assignee : !!t.assignee) ||
      t.assignee === target
    )
      throw conflict("Already assigned. Refresh the inbox.", "changed");
    await invalidate(tx, d.core, l.id, t.id);
    next = await changeThread(tx, t, {
      assignee: target,
      revision,
      waiting: false,
      person: true,
      reason: "assigned",
      lastTakenAt: new Date().toISOString(),
    });
    await notifyAssignment(tx, d, next);
  }
  await d.core.audit.record(tx, {
    action: `messaging.${request.action}`,
    resourceType: "messaging_thread",
    resourceId: t.id,
    metadata: { revision },
  });
  return { id: next.id, revision: next.revision };
}
export function registerHandoff(app: App, d: Deps) {
  app.post(
    "/messaging/threads/:id/transfer",
    {
      ...userRoute(d),
      schema: { params: IdParams, body: MessagingTransfer, response: { 200: MessagingCommandResult } },
    },
    async (req) =>
      d.core.db.withTenant(tenant(req), async (tx) => {
        await d.perms.assertCan(req, tx, "org.read");
        const { l, t } = await lockThread(tx, req.params.id);
        return transferThread(tx, d, l, t, authOf(req).userId, req.body);
      }),
  );
}
