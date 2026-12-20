import { IdParams, MessagingAccount, TelegramConnect } from "@ocw/contracts";
import { messagingCredentials, tenantOf } from "@ocw/db";
import type { App } from "../../core";
import { badRequest, conflict, HttpError } from "../../lib/errors";
import { accountTx, type Deps, userRoute } from "./access";
import { accountView, changeLink } from "./accounts";
import { clearCredentials, opaque, putRecord } from "./credentials";
import { bindIdentity } from "./fingerprint";
import { invalidate } from "./invalidate";
import { acquireLease, fence, type Link } from "./leases";
import { type Connections, requireRetention, trustedOrigin } from "./link-lifecycle";
import { telegramClient } from "./telegram-client";

export function tokenBinding(d: Pick<Deps, "core">, l: Link) {
  return {
    organizationId: l.organizationId,
    provider: l.provider,
    linkId: l.id,
    generation: l.generation,
    kind: "token",
    handle: opaque(d.core, "token", l.id, l.generation),
  };
}
export function connectTelegram(app: App, d: Deps, c: Connections) {
  app.post(
    "/messaging/accounts/:id/telegram",
    {
      ...userRoute(d),
      schema: { params: IdParams, body: TelegramConnect, response: { 200: MessagingAccount } },
    },
    async (req) => {
      trustedOrigin(d, req);
      const { id } = req.params,
        { expectedRevision, token } = req.body;
      await accountTx(d, req, id, expectedRevision, async (_tx, l) => {
        if (l.provider !== "telegram") throw badRequest("Select a Telegram account.");
        requireRetention(l);
        if (d.core.env.OCW_MESSAGING_TELEGRAM !== "on")
          throw new HttpError(503, "telegram_unavailable", "Telegram is disabled.");
      });
      // Verification performs no account mutation and holds no database lock.
      const verified = await telegramClient(d.core.env, token).verify();
      return accountTx(d, req, id, expectedRevision, async (tx, l, userId) => {
        requireRetention(l);
        const failed = async (reason: string) => {
          await d.core.audit.record(tx, {
            action: "messaging.verification",
            resourceType: "messaging_link",
            resourceId: id,
            result: "denied",
            metadata: { reason },
          });
          if (l.enabled) throw conflict("The new credential could not be verified.", reason);
          return accountView(
            tx,
            await changeLink(tx, l, { status: "attention", reason, revision: l.revision + 1 }),
            userId,
          );
        };
        if ("reason" in verified) return failed(verified.reason);
        if (!(await bindIdentity(tx, d.core, l, verified.identity))) return failed("different_account");
        await invalidate(tx, d.core, id);
        await clearCredentials(tx, d.core, id);
        const next = await changeLink(tx, l, {
          ...fence(l),
          revision: l.revision + 1,
          generation: l.generation + 1,
          keyRevision: 0,
        });
        const b = tokenBinding(d, next);
        const secretId = await putRecord(tx, d.core, b, token);
        await tx.insert(messagingCredentials).values({
          organizationId: l.organizationId,
          linkId: id,
          kind: b.kind,
          handle: b.handle,
          generation: b.generation,
          secretId,
        });
        const lease = await acquireLease(tx, next, "syncing");
        const saved = await changeLink(tx, next, {
          enabled: true,
          riskBy: userId,
          riskAt: new Date().toISOString(),
        });
        await d.core.audit.record(tx, {
          action: "messaging.telegram_connected",
          resourceType: "messaging_link",
          resourceId: id,
        });
        tenantOf(tx).afterCommit(async () => {
          await c.stop(id, false);
          c.telegram(lease);
        });
        return accountView(tx, saved, userId);
      });
    },
  );
}
