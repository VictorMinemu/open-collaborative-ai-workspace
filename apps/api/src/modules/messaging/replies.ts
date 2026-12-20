import { IdParams, MessagingAcknowledge, MessagingReply, MessagingStaged } from "@ocw/contracts";
import { messagingOutbox as outbox } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import { type App, authOf, tenant } from "../../core";
import { conflict, forbidden, notFound } from "../../lib/errors";
import { type Deps, inboxAccess, userRoute } from "./access";
import { changeThread } from "./contact-controls";
import { needsReview } from "./delivery-review";
import { checkRevision, lockThread, takeCommand } from "./handoff";
import { stageReply } from "./outbox";
export function registerReplies(app: App, d: Deps) {
  const path = "/messaging/threads/:id",
    auth = userRoute(d);
  app.post(
    path + "/replies",
    { ...auth, schema: { params: IdParams, body: MessagingReply, response: { 200: MessagingStaged } } },
    async (req) =>
      d.core.db.withTenant(tenant(req), async (tx) => {
        await d.perms.assertCan(req, tx, "org.read");
        const { userId } = authOf(req),
          { l, t } = await lockThread(tx, req.params.id);
        if (t.assignee !== userId || !(await inboxAccess(tx, d.perms, l.id, userId, true))) throw forbidden();
        const { commandId, text } = req.body;
        if (await takeCommand(tx, d, t, userId, req.body, t.revision)) {
          const [prior] = await tx
            .select()
            .from(outbox)
            .where(
              and(eq(outbox.commandId, commandId), eq(outbox.threadId, t.id), eq(outbox.humanId, userId)),
            );
          if (!prior) throw conflict("Refresh the inbox.");
          return { id: prior.id, state: prior.state, revision: prior.assignment };
        }
        if (await needsReview(tx, t)) throw conflict("Review the uncertain delivery first.");
        return stageReply(tx, d.core, l, t, { humanId: userId, commandId }, text);
      }),
  );
  app.post(
    path + "/acknowledge",
    { ...auth, schema: { params: IdParams, body: MessagingAcknowledge, response: { 200: MessagingStaged } } },
    async (req) =>
      d.core.db.withTenant(tenant(req), async (tx) => {
        await d.perms.assertCan(req, tx, "org.read");
        const { userId } = authOf(req),
          { l, t } = await lockThread(tx, req.params.id);
        if (t.assignee !== userId || !(await inboxAccess(tx, d.perms, l.id, userId, true))) throw forbidden();
        checkRevision(t, req.body.expectedRevision);
        const [intent] = await tx
          .select()
          .from(outbox)
          .where(and(eq(outbox.id, req.body.deliveryId), eq(outbox.threadId, t.id)))
          .for("update");
        if (intent?.state !== "unknown") throw notFound();
        if (!intent.acknowledgedAt) {
          await tx.update(outbox).set({ acknowledgedAt: sql`now()` }).where(eq(outbox.id, intent.id));
          if (t.disclosureId === intent.id) await changeThread(tx, t, { disclosureId: null });
          await d.core.audit.record(tx, {
            action: "messaging.outcome_reviewed",
            resourceType: "messaging_delivery",
            resourceId: intent.id,
          });
        }
        return { id: intent.id, state: intent.state, revision: t.revision };
      }),
  );
}
