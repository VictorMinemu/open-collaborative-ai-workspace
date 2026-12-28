import {
  PERSONAL_DEFAULT_DAYS,
  type PersonalAccessReason,
  PersonalLinkRequest,
  PersonalWhatsAppStatus,
} from "@ocw/contracts";
import { messagingLinks, messagingPersonal, type Tx } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { type App, authOf, tenant } from "../../core";
import { conflict, HttpError } from "../../lib/errors";
import { type Deps, userRoute } from "./access";
import { changeLink } from "./accounts";
import { type Connections, trustedOrigin } from "./link-lifecycle";
import { loadPersonalLink, personalAccess, personalStatus } from "./personal-state";

// Phase 34 (D-01, D-02, D-06, PWA-01, PWA-02): the member's own WhatsApp. Every route resolves the link from the
// signed-in member only (never a link id or a user id from the client) and runs as that member, so the owner-only
// policies apply; nobody else, an admin included, reaches it. Every POST is CSRF-checked like the org routes.

const REFUSALS: Record<PersonalAccessReason, string> = {
  not_enabled: "Your organization has not turned on personal WhatsApp.",
  not_allowed: "You are not allowed to link your WhatsApp.",
  not_member: "You are not an active member of this organization.",
};
export function personalRefusal(reason: PersonalAccessReason) {
  return new HttpError(403, reason, REFUSALS[reason]);
}

/** In the signed-in member's transaction: refuses unless `personalAccess` holds. */
export async function asAllowedOwner<T>(
  d: Deps,
  req: FastifyRequest,
  tx: Tx,
  fn: () => Promise<T>,
): Promise<T> {
  await d.perms.assertCan(req, tx, "org.read");
  const access = await personalAccess(d, tx, authOf(req).userId);
  if (!access.ok) throw personalRefusal(access.reason);
  return fn();
}

export function registerPersonalRoutes(app: App, d: Deps, c: Connections) {
  const { core } = d,
    auth = userRoute(d),
    base = "/me/whatsapp";
  const status = (tx: Tx, userId: string) => personalStatus(d, tx, userId, !!c.whatsapp);

  app.get(base, { ...auth, schema: { response: { 200: PersonalWhatsAppStatus } } }, async (req) =>
    core.db.withTenant(tenant(req), async (tx) => {
      await d.perms.assertCan(req, tx, "org.read");
      return status(tx, authOf(req).userId);
    }),
  );

  app.post(
    `${base}/link`,
    { ...auth, schema: { body: PersonalLinkRequest, response: { 200: PersonalWhatsAppStatus } } },
    async (req) => {
      trustedOrigin(d, req);
      const { organizationId, userId } = authOf(req);
      const { scope, suggest, expectedRevision } = req.body;
      const retentionDays = req.body.retentionDays ?? PERSONAL_DEFAULT_DAYS;
      const historyDays = Math.min(req.body.historyDays ?? PERSONAL_DEFAULT_DAYS, retentionDays);
      return core.db.withTenant(tenant(req), (tx) =>
        asAllowedOwner(d, req, tx, async () => {
          const now = new Date().toISOString();
          const existing = await loadPersonalLink(tx, userId, true);
          if (existing) {
            if (expectedRevision !== undefined && expectedRevision !== existing.revision)
              throw conflict("Your WhatsApp link changed. Reload and try again.", "changed");
            // The same row is reused on every re-link. Its starting choices refresh only while nothing is linked.
            if (
              !existing.writer &&
              !existing.keyRevision &&
              ["setup", "disconnected"].includes(existing.status)
            ) {
              await changeLink(tx, existing, { riskAt: now, riskBy: userId });
              await tx
                .update(messagingPersonal)
                .set({
                  scope,
                  suggestRequested: !!suggest,
                  riskAcknowledgedAt: now,
                  revision: sql`${messagingPersonal.revision} + 1`,
                  updatedAt: now,
                })
                .where(eq(messagingPersonal.linkId, existing.id));
            }
            return status(tx, userId);
          }
          const [link] = await tx
            .insert(messagingLinks)
            .values({
              organizationId,
              createdBy: userId,
              ownerUserId: userId,
              provider: "whatsapp",
              mode: "personal",
              label: "WhatsApp",
              retentionDays,
              retentionBy: userId,
              retentionRevision: 1,
              retentionAt: now,
              riskBy: userId,
              riskAt: now,
            })
            .onConflictDoNothing()
            .returning();
          // A concurrent request created it first: answer with that one.
          if (!link) return status(tx, userId);
          await tx.insert(messagingPersonal).values({
            organizationId,
            linkId: link.id,
            ownerUserId: userId,
            scope,
            suggestRequested: !!suggest,
            historyDays,
            retentionDays,
            riskAcknowledgedAt: now,
          });
          await core.audit.record(tx, {
            action: "messaging.personal_link_created",
            resourceType: "messaging_link",
            resourceId: link.id,
          });
          return status(tx, userId);
        }),
      );
    },
  );
}
