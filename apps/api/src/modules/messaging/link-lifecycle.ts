import {
  IdParams,
  MessagingAccount,
  MessagingChallenge,
  MessagingDisconnect,
  MessagingDisconnected,
  MessagingQrFrame,
  MessagingQrRead,
  MessagingStart,
  MessagingVersion,
} from "@ocw/contracts";
import { type Tx, tenantOf, messagingThreads as threads } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { type App, authOf } from "../../core";
import { badRequest, conflict, forbidden, HttpError } from "../../lib/errors";
import { accountTx, type Deps, userRoute } from "./access";
import { accountView, changeLink } from "./accounts";
import { clearCredentials } from "./credentials";
import { invalidate } from "./invalidate";
import { acquireLease, fence, type Lease, type Link } from "./leases";
import type { PersonalSyncReason } from "./personal-state";
import type { PersonalHistoryResult, PersonalRef, PersonalSyncResult } from "./personal-window";
import type { PairingFrames } from "./qr";

export interface Connections {
  frames: PairingFrames;
  whatsapp: { start(lease: Lease, revision: number): Promise<void> } | null;
  telegram(lease: Lease): void;
  stop(id: string, revoke: boolean): Promise<boolean>;
  /**
   * Phase 34 sync windows (personal-window.ts), wired by the module (optional so test doubles can omit them). Opens or extends a personal link's window; access is re-checked and a
   * denied link's window ends. Throws `PersonalBusy` at the running-worker cap (the sync job then retries).
   */
  syncPersonal?(link: PersonalRef, reason: PersonalSyncReason): Promise<PersonalSyncResult>;
  /** Sends the stored scope to the running worker, or opens a window whose `start` carries it. */
  pushScope?(link: PersonalRef): Promise<void>;
  /** Paced on-demand history of newly allowed chats (`messaging_personal_chats.id`), within `history_days`. */
  fetchHistory?(link: PersonalRef, chatIds: string[]): Promise<PersonalHistoryResult>;
  /** Resolves once a window's worker has drained (opening one if needed); rejects after `timeoutMs`. */
  ready?(link: PersonalRef, timeoutMs: number): Promise<void>;
  /** WR-03: reserves a personal worker slot for a pairing (throws `PersonalBusy` at the cap); returns its release. */
  reservePairing?(linkId: string): () => void;
}
export function trustedOrigin(d: Deps, req: FastifyRequest) {
  const { OCW_PUBLIC_WEB_URL: web, OCW_PUBLIC_API_URL: api } = d.core.env;
  if (!req.headers.origin || ![web, api].some((url) => new URL(url).origin === req.headers.origin))
    throw forbidden();
}
export function requireRetention(l: Link) {
  if (
    !l.retentionDays ||
    !l.retentionAt ||
    !l.retentionBy ||
    !l.retentionRevision ||
    l.retentionRevision > l.revision
  )
    throw conflict("Choose and acknowledge how long to keep messages.", "retention_required");
}
export async function dropAddresses(d: Deps, tx: Tx, id: string) {
  const refs = await tx.select({ id: threads.addressId }).from(threads).where(eq(threads.linkId, id));
  await tx.update(threads).set({ addressId: null, fresh: false }).where(eq(threads.linkId, id));
  for (const r of refs) if (r.id) await d.core.secrets.remove(tx, r.id);
}
export function registerLinkLifecycle(app: App, d: Deps, c: Connections) {
  const base = "/messaging/accounts/:id",
    auth = userRoute(d);
  app.post(
    `${base}/pair`,
    { ...auth, schema: { params: IdParams, body: MessagingStart, response: { 200: MessagingChallenge } } },
    async (req) => {
      trustedOrigin(d, req);
      const { id } = req.params;
      return accountTx(d, req, id, req.body.expectedRevision, async (tx, l, userId) => {
        if (l.provider !== "whatsapp") throw badRequest("Select a WhatsApp Web account.");
        const worker = c.whatsapp;
        if (!worker)
          throw new HttpError(503, "whatsapp_unavailable", "The WhatsApp Web worker is unavailable.");
        requireRetention(l);
        if (l.keyRevision > 0) throw conflict("Revoke this linked session before starting a new one.");
        const lease = await acquireLease(tx, l, "pairing");
        const saved = await changeLink(tx, l, { riskAt: new Date().toISOString(), riskBy: userId });
        const challenge = c.frames.begin(saved, authOf(req));
        tenantOf(tx).afterCommit(async () => {
          try {
            await worker.start(lease, l.revision);
          } catch {
            c.frames.cancel(id);
          }
        });
        await d.core.audit.record(tx, {
          action: "messaging.pair",
          resourceType: "messaging_link",
          resourceId: id,
        });
        return challenge;
      });
    },
  );
  app.post(
    `${base}/pair/cancel`,
    {
      ...auth,
      schema: { params: IdParams, body: MessagingQrRead, response: { 200: MessagingAccount } },
    },
    async (req) => {
      trustedOrigin(d, req);
      return accountTx(d, req, req.params.id, req.body.expectedRevision, async (tx, l, userId) => {
        if (!c.frames.canCancel(l, authOf(req), req.body))
          throw conflict("This code is no longer available.");
        await clearCredentials(tx, d.core, l.id);
        const saved = await changeLink(tx, l, {
          ...fence(l),
          keyRevision: 0,
          generation: l.generation + 1,
          automatic: false,
          claimed: false,
          revision: l.revision + 1,
          status: "disconnected",
          reason: null,
        });
        await d.core.audit.record(tx, {
          action: "messaging.pair_cancelled",
          resourceType: "messaging_link",
          resourceId: l.id,
        });
        tenantOf(tx).afterCommit(async () => {
          c.frames.cancel(l.id);
          await c.stop(l.id, false);
        });
        return accountView(tx, saved, userId);
      });
    },
  );
  app.post(
    `${base}/qr`,
    {
      ...auth,
      schema: { params: IdParams, body: MessagingQrRead, response: { 200: MessagingQrFrame.nullable() } },
    },
    async (req) => {
      trustedOrigin(d, req);
      return accountTx(d, req, req.params.id, req.body.expectedRevision, async (tx, l) => {
        if (l.status !== "pairing") return null;
        const frame = c.frames.consume(l, authOf(req), req.body);
        if (frame)
          await d.core.audit.record(tx, {
            action: "messaging.qr_consumed",
            resourceType: "messaging_link",
            resourceId: l.id,
          });
        return frame;
      });
    },
  );
  app.post(
    `${base}/reconnect`,
    { ...auth, schema: { params: IdParams, body: MessagingVersion, response: { 200: MessagingAccount } } },
    async (req) => {
      trustedOrigin(d, req);
      return accountTx(d, req, req.params.id, req.body.expectedRevision, async (tx, l, userId) => {
        requireRetention(l);
        const worker = c.whatsapp;
        if (!worker || l.provider !== "whatsapp" || !l.fingerprint || !l.keyRevision || !l.riskBy)
          throw conflict("This session cannot reconnect.");
        const lease = await acquireLease(tx, l, "syncing");
        const saved = await changeLink(tx, l, { revision: l.revision + 1, riskBy: userId });
        await d.core.audit.record(tx, {
          action: "messaging.reconnect",
          resourceType: "messaging_link",
          resourceId: l.id,
        });
        tenantOf(tx).afterCommit(() => worker.start(lease, saved.revision));
        return accountView(tx, saved, userId);
      });
    },
  );
  app.post(
    `${base}/disconnect`,
    {
      ...auth,
      schema: { params: IdParams, body: MessagingDisconnect, response: { 200: MessagingDisconnected } },
    },
    async (req) => {
      trustedOrigin(d, req);
      const { revoke, expectedRevision } = req.body;
      const account = await accountTx(d, req, req.params.id, expectedRevision, async (tx, l, userId) => {
        const purge = revoke || l.provider === "telegram" || l.status === "pairing";
        const saved = await changeLink(tx, l, {
          ...fence(l),
          revision: l.revision + 1,
          status: "disconnected",
          reason: null,
          automatic: false,
          ...(purge ? { generation: l.generation + 1, keyRevision: 0, claimed: false } : {}),
        });
        await invalidate(tx, d.core, l.id);
        if (purge) {
          await clearCredentials(tx, d.core, l.id);
          await dropAddresses(d, tx, l.id);
        }
        await d.core.audit.record(tx, {
          action: revoke ? "messaging.revoked" : "messaging.disconnected",
          resourceType: "messaging_link",
          resourceId: l.id,
        });
        return accountView(tx, saved, userId);
      });
      c.frames.cancel(account.id);
      const confirmed = await c.stop(account.id, revoke).catch(() => false);
      return {
        account,
        remote: !revoke
          ? ("not_requested" as const)
          : confirmed
            ? ("revoked" as const)
            : ("unconfirmed" as const),
      };
    },
  );
}
