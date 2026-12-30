import {
  MessagingQrFrame,
  PERSONAL_DEFAULT_DAYS,
  type PersonalAccessReason,
  PersonalChatsPage,
  PersonalChatsQuery,
  PersonalCodeFrame,
  PersonalCodeRead,
  PersonalDisconnected,
  PersonalLinkRequest,
  PersonalPairChallenge,
  PersonalPairCodeRequest,
  PersonalPairRequest,
  PersonalQrRead,
  PersonalScopeAnswer,
  PersonalScopeRequest,
  PersonalSettingsPatch,
  PersonalWhatsAppStatus,
} from "@ocw/contracts";
import { messagingLinks, messagingPersonal, type Tx, tenantOf } from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { type App, authOf, tenant } from "../../core";
import { badRequest, conflict, HttpError, notFound } from "../../lib/errors";
import { type Deps, userRoute } from "./access";
import { changeLink } from "./accounts";
import { clearCredentials } from "./credentials";
import { invalidate } from "./invalidate";
import { acquireLease, fence, type Link } from "./leases";
import { type Connections, requireRetention, trustedOrigin } from "./link-lifecycle";
import { admitPairCode, PAIR_CODE_LIMITS, PAIR_QR_LIMITS } from "./personal-pair-limits";
import { listChats, saveScope, saveSettings } from "./personal-scope";
import { closePurgedSends, draftsToPurge } from "./personal-send";
import { loadPersonalLink, personalAccess, personalStatus } from "./personal-state";
import { PersonalBusy } from "./personal-window";
import type { PairingMethod } from "./qr";

// Phase 34 (D-01, D-02, D-06, PWA-01, PWA-02): the member's own WhatsApp. Every route resolves the link from the
// signed-in member only (never a link id or a user id from the client) and runs as that member, so the owner-only
// policies apply; nobody else, an admin included, reaches it. Every POST is CSRF-checked like the org routes.

/** How long a disconnect waits for a sync window, so the phone can be told to drop the device. */
const DISCONNECT_READY_MS = 15_000;
/** A verified link a sync window can reopen (not a pairing in progress). */
const syncable = (l: Link) =>
  ["connected", "syncing", "paused"].includes(l.status) && !!l.verifiedAt && l.keyRevision > 0 && l.claimed;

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
  /** The signed-in member's own link, locked, at the revision they saw. Nobody else has one to name. */
  const ownerTx = <T>(
    req: FastifyRequest,
    revision: number | undefined,
    fn: (tx: Tx, l: Link, userId: string) => Promise<T>,
    lock = true,
  ) =>
    core.db.withTenant(tenant(req), async (tx) => {
      await d.perms.assertCan(req, tx, "org.read");
      const { userId } = authOf(req);
      const l = await loadPersonalLink(tx, userId, lock);
      if (!l) throw notFound();
      if (revision !== undefined && revision !== l.revision)
        throw conflict("Your WhatsApp link changed. Reload and try again.", "changed");
      return fn(tx, l, userId);
    });
  /** Every refusal a pairing can meet before anything is sent; returns the worker to start. */
  const pairable = async (tx: Tx, l: Link, userId: string) => {
    const access = await personalAccess(d, tx, userId);
    if (!access.ok) throw personalRefusal(access.reason);
    const worker = c.whatsapp;
    if (!worker) throw new HttpError(503, "whatsapp_unavailable", "The WhatsApp Web worker is unavailable.");
    requireRetention(l);
    // A link in attention may link again without a disconnect (CR-01): its chats stay, and only the same number can
    // bind to it (a different one ends as `different_account`). A working link must be disconnected first.
    if (l.keyRevision > 0 && l.status !== "attention")
      throw conflict("Disconnect this WhatsApp before linking again.", "linked");
    if (l.writer) throw conflict("A connection is still active", "writer_busy");
    return worker;
  };
  /** QR or code: the org lifecycle's lease, frames and worker start, for the owner's own link only. */
  const pair = async (req: FastifyRequest, revision: number, how: PairingMethod) => {
    if (how.method === "code") {
      // The pairing-code limits are admitted in Redis outside any transaction, so a slow Redis never holds the link's
      // row lock. They run only after the same checks pass in a read-only pass, and the locked pass checks again.
      const organizationId = await ownerTx(
        req,
        revision,
        async (tx, l, userId) => {
          await pairable(tx, l, userId);
          return tenantOf(tx).organizationId;
        },
        false,
      );
      await admitPairCode(core, organizationId, authOf(req).userId, how.phone);
    }
    // WR-03: the pairing's worker takes a slot under OCW_MESSAGING_PERSONAL_MAX_LIVE until it has started.
    let release: (() => void) | undefined;
    const reserve = (id: string) => {
      try {
        release = c.reservePairing?.(id);
      } catch (error) {
        if (error instanceof PersonalBusy)
          throw new HttpError(
            503,
            "busy",
            "Too many WhatsApp connections are starting. Try again in a minute.",
          );
        throw error;
      }
    };
    try {
      return await pairTx(req, revision, how, reserve, () => {
        release?.();
        release = undefined;
      });
    } catch (error) {
      release?.();
      throw error;
    }
  };
  const pairTx = (
    req: FastifyRequest,
    revision: number,
    how: PairingMethod,
    reserve: (id: string) => void,
    started: () => void,
  ) =>
    ownerTx(req, revision, async (tx, found, userId) => {
      const worker = await pairable(tx, found, userId);
      reserve(found.id);
      let l = found;
      if (l.keyRevision > 0) {
        // Linking again from attention: the old device's credentials go (as `pair/cancel` does), the chats stay.
        await clearCredentials(tx, core, l.id);
        l = await changeLink(tx, l, {
          keyRevision: 0,
          generation: l.generation + 1,
          automatic: false,
          claimed: false,
        });
      }
      const lease = await acquireLease(tx, l, "pairing");
      const saved = await changeLink(tx, l, { riskAt: new Date().toISOString(), riskBy: userId });
      await core.audit.record(tx, {
        action: "messaging.personal_pair",
        resourceType: "messaging_link",
        resourceId: l.id,
        metadata: { method: how.method },
      });
      const challenge = c.frames.begin(saved, authOf(req), how);
      tenantOf(tx).afterCommit(async () => {
        try {
          await worker.start(lease, l.revision);
        } catch {
          c.frames.cancel(l.id);
        } finally {
          started();
        }
      });
      return { ...challenge, method: how.method };
    });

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
              // WR-04: a re-link starts from the windows asked for now, like a new link, and sending stays off.
              await changeLink(tx, existing, {
                riskAt: now,
                riskBy: userId,
                retentionDays,
                retentionBy: userId,
                retentionRevision: existing.revision,
                retentionAt: now,
              });
              await tx
                .update(messagingPersonal)
                .set({
                  scope,
                  suggestRequested: !!suggest,
                  historyDays,
                  retentionDays,
                  allowSend: false,
                  sendByWords: false,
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

  app.post(
    `${base}/pair`,
    {
      // A fresh config and onRequest array for this route (WR-03), like `pair-code`'s.
      config: {
        authz: "user" as const,
        rateLimit: {
          max: PAIR_QR_LIMITS.perUser,
          timeWindow: PAIR_QR_LIMITS.windowSeconds * 1000,
          hook: "preHandler" as const,
          keyGenerator: (r: FastifyRequest) => `whatsapp-pair-qr:${r.auth?.userId ?? r.ip}`,
        },
      },
      onRequest: [core.identity.requireUser],
      schema: { body: PersonalPairRequest, response: { 200: PersonalPairChallenge } },
    },
    async (req) => {
      trustedOrigin(d, req);
      return pair(req, req.body.expectedRevision, { method: "qr" });
    },
  );

  // The number is used for this one pairing request: kept only in the in-memory pending pairing until the worker's
  // `ready` takes it. It is never in a URL, a log field, an error message, a response or a row. An invalid one gets a
  // fixed sentence, never the schema's issues.
  app.post(
    `${base}/pair-code`,
    {
      // A fresh config and onRequest array for this route: the rate-limit plugin appends its hook to the route's own.
      config: {
        authz: "user" as const,
        rateLimit: {
          max: PAIR_CODE_LIMITS.perUser,
          timeWindow: PAIR_CODE_LIMITS.windowSeconds * 1000,
          hook: "preHandler" as const,
          keyGenerator: (r: FastifyRequest) => `whatsapp-pair-code:${r.auth?.userId ?? r.ip}`,
        },
      },
      onRequest: [core.identity.requireUser],
      attachValidation: true,
      schema: { body: PersonalPairCodeRequest, response: { 200: PersonalPairChallenge } },
    },
    async (req) => {
      if (req.validationError) throw badRequest("Enter the number with its country code.", "invalid_phone");
      trustedOrigin(d, req);
      return pair(req, req.body.expectedRevision, { method: "code", phone: req.body.phone });
    },
  );

  app.post(
    `${base}/qr`,
    { ...auth, schema: { body: PersonalQrRead, response: { 200: MessagingQrFrame.nullable() } } },
    async (req) => {
      trustedOrigin(d, req);
      return ownerTx(req, req.body.expectedRevision, async (tx, l) => {
        if (l.status !== "pairing") return null;
        const frame = c.frames.consume(l, authOf(req), req.body);
        if (frame)
          await core.audit.record(tx, {
            action: "messaging.qr_consumed",
            resourceType: "messaging_link",
            resourceId: l.id,
          });
        return frame;
      });
    },
  );

  app.post(
    `${base}/code`,
    { ...auth, schema: { body: PersonalCodeRead, response: { 200: PersonalCodeFrame.nullable() } } },
    async (req) => {
      trustedOrigin(d, req);
      return ownerTx(req, req.body.expectedRevision, async (_tx, l) =>
        l.status === "pairing" ? c.frames.consumeCode(l, authOf(req), req.body) : null,
      );
    },
  );

  app.post(
    `${base}/pair/cancel`,
    { ...auth, schema: { body: PersonalQrRead, response: { 200: PersonalWhatsAppStatus } } },
    async (req) => {
      trustedOrigin(d, req);
      return ownerTx(req, req.body.expectedRevision, async (tx, l, userId) => {
        if (!c.frames.canCancel(l, authOf(req), req.body))
          throw conflict("This code is no longer available.");
        await clearCredentials(tx, core, l.id);
        // A cancelled link-again (the link kept its number and chats, CR-01) goes back to attention; Disconnect
        // remains the way to purge it. A first pairing has nothing to keep.
        const relink = !!l.fingerprint;
        await changeLink(tx, l, {
          ...fence(l),
          keyRevision: 0,
          generation: l.generation + 1,
          automatic: false,
          claimed: false,
          revision: l.revision + 1,
          status: relink ? "attention" : "disconnected",
          reason: relink ? "lost" : null,
        });
        await core.audit.record(tx, {
          action: "messaging.personal_pair_cancelled",
          resourceType: "messaging_link",
          resourceId: l.id,
        });
        tenantOf(tx).afterCommit(async () => {
          c.frames.cancel(l.id);
          await c.stop(l.id, false);
        });
        return status(tx, userId);
      });
    },
  );

  // Phase 34-15 (D-02): what Alter reads. Only the signed-in member lists their chat names and changes their scope.
  app.get(
    `${base}/chats`,
    { ...auth, schema: { querystring: PersonalChatsQuery, response: { 200: PersonalChatsPage } } },
    async (req) =>
      core.db.withTenant(tenant(req), async (tx) => {
        await d.perms.assertCan(req, tx, "org.read");
        return listChats(tx, await loadPersonalLink(tx, authOf(req).userId), req.query);
      }),
  );

  app.put(
    `${base}/scope`,
    { ...auth, schema: { body: PersonalScopeRequest, response: { 200: PersonalScopeAnswer } } },
    async (req) => {
      trustedOrigin(d, req);
      return ownerTx(
        req,
        undefined,
        (tx, l, userId) => saveScope(d, c, tx, l, userId, req.body, status),
        !req.body.dryRun,
      );
    },
  );

  app.patch(
    `${base}/settings`,
    { ...auth, schema: { body: PersonalSettingsPatch, response: { 200: PersonalWhatsAppStatus } } },
    async (req) => {
      trustedOrigin(d, req);
      return ownerTx(req, undefined, (tx, l, userId) => saveSettings(d, tx, l, userId, req.body, status));
    },
  );

  // Disconnect is complete (D-02): the device is logged out, the sealed credentials go (as the owner), every personal
  // chat, message, cursor and draft of the member is purged and the number is released, so the same row can link
  // another number later. It works whatever the switch or the grain say: a member can always withdraw.
  app.post(
    `${base}/disconnect`,
    { ...auth, schema: { body: PersonalPairRequest, response: { 200: PersonalDisconnected } } },
    async (req) => {
      trustedOrigin(d, req);
      const { organizationId } = authOf(req);
      // 34-10 hand-off: between windows no worker runs, so nothing could log the device out on the phone. A synced link
      // first gets a window (bounded wait); only when none opens (switch off, cap, worker down) is the answer unconfirmed.
      const current = await ownerTx(req, req.body.expectedRevision, async (_tx, l) => l, false);
      if (syncable(current))
        await c.ready?.({ organizationId, linkId: current.id }, DISCONNECT_READY_MS).catch(() => {});
      const result = await ownerTx(req, req.body.expectedRevision, async (tx, l, userId) => {
        await changeLink(tx, l, {
          ...fence(l),
          revision: l.revision + 1,
          status: "disconnected",
          reason: null,
          automatic: false,
          generation: l.generation + 1,
          keyRevision: 0,
          claimed: false,
          fingerprint: null,
          masked: null,
          verifiedAt: null,
        });
        await invalidate(tx, core, l.id);
        await clearCredentials(tx, core, l.id);
        const purged = await draftsToPurge(tx, l.id);
        await tx.execute(
          sql`select link_id from app.purge_personal_whatsapp_of(${organizationId}::uuid, ${userId}::uuid)`,
        );
        // The purged drafts' open send cards close in this transaction and leave the pending cap.
        await closePurgedSends(tx, core, purged);
        await core.audit.record(tx, {
          action: "messaging.personal_disconnected",
          resourceType: "messaging_link",
          resourceId: l.id,
        });
        return { id: l.id, status: await status(tx, userId) };
      });
      c.frames.cancel(result.id);
      const confirmed = await c.stop(result.id, true).catch(() => false);
      return { status: result.status, remote: confirmed ? ("revoked" as const) : ("unconfirmed" as const) };
    },
  );
}
