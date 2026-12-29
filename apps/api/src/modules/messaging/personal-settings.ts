import { PersonalOrgSettings, PersonalOrgSettingsUpdate } from "@ocw/contracts";
import { messagingLinks, messagingOrgSettings, tenantOf } from "@ocw/db";
import { and, count, eq, isNotNull, ne } from "drizzle-orm";
import { type App, authOf, tenant } from "../../core";
import { conflict } from "../../lib/errors";
import { type Deps, userRoute } from "./access";
import { changeLink } from "./accounts";
import { fence, lockLink } from "./leases";
import { type Connections, trustedOrigin } from "./link-lifecycle";
import { personalLinkAllowed, personalSwitch } from "./personal-state";
import { syncableLink } from "./personal-window";

// Phase 34 (D-01, PWA-01): the organization switch "personal WhatsApp for agents", off by default, for viewers with
// `messaging.manage`. The admin sees the switch and how many members linked, never who or anything of their links.
// Turning it off stops every running personal worker (fenced as paused); nothing is deleted, and turning it back on
// resumes each paused link whose owner may still use it.

/** User-less: the owner-only link policy hides personal links from the admin, so the count reads tenant-wide. */
function personalLinks(d: Deps, organizationId: string) {
  return d.core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const [linked] = await tx
      .select({ n: count() })
      .from(messagingLinks)
      .where(and(eq(messagingLinks.mode, "personal"), ne(messagingLinks.status, "disconnected")));
    const running = await tx
      .select({ id: messagingLinks.id })
      .from(messagingLinks)
      .where(and(eq(messagingLinks.mode, "personal"), isNotNull(messagingLinks.writer)));
    return { linkedCount: Number(linked?.n ?? 0), running: running.map((r) => r.id) };
  });
}

/** Stops each running personal worker of the organization and fences its lease (status paused, nothing erased). */
async function pauseAll(d: Deps, c: Connections, organizationId: string) {
  const { running } = await personalLinks(d, organizationId);
  for (const id of running) {
    await c.stop(id, false).catch(() => false);
    await d.core.db
      .withTenant({ organizationId, userId: null }, async (tx) => {
        const l = await lockLink(tx, id);
        if (l.mode !== "personal" || !l.writer) return;
        await changeLink(tx, l, { ...fence(l), status: "paused", reason: null, revision: l.revision + 1 });
      })
      .catch(() => {});
  }
}

/**
 * Phase 34 review CR-02: the switch back on resumes every paused personal link whose owner may still use personal
 * WhatsApp (an active member with `messaging.personal`). Status only: no worker starts; the next sync window (a
 * follow-up, a read, a send) opens it. A link the owner may not use stays paused. User-less, ids only.
 */
async function resumeAll(d: Deps, organizationId: string) {
  const paused = await d.core.db.withTenant({ organizationId, userId: null }, (tx) =>
    tx
      .select({ id: messagingLinks.id })
      .from(messagingLinks)
      .where(and(eq(messagingLinks.mode, "personal"), eq(messagingLinks.status, "paused"))),
  );
  for (const { id } of paused)
    await d.core.db
      .withTenant({ organizationId, userId: null }, async (tx) => {
        const l = await lockLink(tx, id);
        if (l.mode !== "personal" || l.status !== "paused" || l.writer || !syncableLink(l)) return;
        if (!(await personalLinkAllowed(d, tx, l))) return;
        await changeLink(tx, l, { status: "connected", reason: null, revision: l.revision + 1 });
      })
      .catch(() => {});
}

export function registerPersonalSettings(app: App, d: Deps, c: Connections) {
  const { core, perms } = d,
    auth = userRoute(d),
    path = "/messaging/personal-settings";
  const view = async (organizationId: string, s: { enabled: boolean; revision: number }) =>
    PersonalOrgSettings.parse({
      ...s,
      available: !!c.whatsapp,
      linkedCount: (await personalLinks(d, organizationId)).linkedCount,
    });

  app.get(path, { ...auth, schema: { response: { 200: PersonalOrgSettings } } }, async (req) => {
    const s = await core.db.withTenant(tenant(req), async (tx) => {
      await perms.assertCan(req, tx, "messaging.manage");
      return personalSwitch(tx);
    });
    return view(authOf(req).organizationId, s);
  });

  app.put(
    path,
    { ...auth, schema: { body: PersonalOrgSettingsUpdate, response: { 200: PersonalOrgSettings } } },
    async (req) => {
      trustedOrigin(d, req);
      const { organizationId, userId } = authOf(req);
      const { enabled, expectedRevision } = req.body;
      const saved = await core.db.withTenant(tenant(req), async (tx) => {
        await perms.assertCan(req, tx, "messaging.manage");
        await tx.insert(messagingOrgSettings).values({ organizationId }).onConflictDoNothing();
        const [row] = await tx.select().from(messagingOrgSettings).for("update");
        if (!row || row.revision !== expectedRevision)
          throw conflict("Another admin changed this setting.", "changed");
        const [next] = await tx
          .update(messagingOrgSettings)
          .set({
            personalWhatsapp: enabled,
            revision: row.revision + 1,
            updatedBy: userId,
            updatedAt: new Date().toISOString(),
          })
          .where(eq(messagingOrgSettings.organizationId, organizationId))
          .returning();
        if (!next) throw new Error("Missing messaging settings");
        await core.audit.record(tx, {
          action: "messaging.personal_switch_changed",
          resourceType: "organization",
          resourceId: organizationId,
          metadata: { enabled },
        });
        if (row.personalWhatsapp && !enabled) tenantOf(tx).afterCommit(() => pauseAll(d, c, organizationId));
        if (!row.personalWhatsapp && enabled) tenantOf(tx).afterCommit(() => resumeAll(d, organizationId));
        return { enabled: next.personalWhatsapp, revision: next.revision };
      });
      return view(organizationId, saved);
    },
  );
}
