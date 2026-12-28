import {
  messagingOutbox as deliveries,
  messagingLinks as links,
  messagingMessages as messages,
  type Tx,
  tenantOf,
  messagingThreads as threads,
  messagingGenerations as turns,
} from "@ocw/db";
import { and, eq, gt, inArray, isNotNull, isNull, lt, lte, or, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { createPermissionService } from "../organization";
import { type Deps, inboxAccess, mayManageLink } from "./access";
import { changeLink } from "./accounts";
import { changeThread, holdForHuman } from "./contact-controls";
import { liveDecision } from "./decision";
import { enqueueExternalTurn } from "./external-events";
import { invalidate } from "./invalidate";
import { acquireLease, fence, type Link, lockLink } from "./leases";
import type { Connections } from "./link-lifecycle";
import { notifyAssignment } from "./notices";
import { enqueueDelivery } from "./outbox";
import { expireStalePersonalLease, registerPersonalMaintenance } from "./personal-retention";
import type { Thread } from "./routing";
import { reconcile } from "./settlement";

async function recoverTurns(tx: Tx, d: Deps, l: Link) {
  const now = Date.now();
  const targets = await tx
    .select()
    .from(turns)
    .where(
      and(
        eq(turns.linkId, l.id),
        isNull(turns.stoppedAt),
        inArray(turns.state, ["claimed", "reserved", "attempted"]),
        or(lte(turns.claimUntil, sql`now()`), lt(turns.createdAt, sql`now()-interval '30 seconds'`)),
      ),
    )
    .orderBy(turns.id)
    .limit(64);
  for (const g of targets) {
    const [t] = await tx.select().from(threads).where(eq(threads.id, g.threadId)).for("update");
    if (!t) continue;
    if (g.attemptedAt) {
      if (Date.parse(g.attemptedAt) + 60000 > now) continue;
      await reconcile(tx, d.core, l, t, g, null);
      await notifyAssignment(tx, d, await holdForHuman(tx, d.core, t, "billing_review"));
      break;
    }
    if (g.claimUntil && Date.parse(g.claimUntil) > now) continue;
    const p = await liveDecision(tx, d, l, t, g);
    if (!p) {
      await notifyAssignment(tx, d, await holdForHuman(tx, d.core, t, "expired"));
      continue;
    }
    await enqueueExternalTurn(tx, d.core, g, p.revision);
  }
}
async function recoverOutbox(tx: Tx, d: Deps, l: Link) {
  const intents = await tx
    .select()
    .from(deliveries)
    .where(
      and(
        eq(deliveries.linkId, l.id),
        inArray(deliveries.state, ["queued", "attempting"]),
        lt(deliveries.createdAt, sql`now()-interval '30 seconds'`),
      ),
    )
    .orderBy(deliveries.id)
    .limit(64);
  for (const intent of intents) {
    if (intent.state === "queued") {
      if (!intent.retryAt || Date.parse(intent.retryAt) <= Date.now())
        await enqueueDelivery(tx, d.core, intent);
    } else if (intent.attemptedAt && Date.parse(intent.attemptedAt) + 60000 <= Date.now()) {
      await tx.update(deliveries).set({ state: "unknown" }).where(eq(deliveries.id, intent.id));
      const [t] = await tx.select().from(threads).where(eq(threads.id, intent.threadId)).for("update");
      if (t) await notifyAssignment(tx, d, await holdForHuman(tx, d.core, t, "unknown"));
      await d.core.audit.record(tx, {
        action: "messaging.delivery_unknown",
        resourceType: "messaging_delivery",
        resourceId: intent.id,
      });
    }
  }
}
type Account = { organizationId: string; linkId: string };
export async function maintainAccount(core: Core, data: Account, c?: Connections) {
  const d = { core, perms: createPermissionService(core) };
  await core.db.withTenant({ organizationId: data.organizationId, userId: null }, async (tx) => {
    let l = await lockLink(tx, data.linkId);
    // The org inbox's lease, thread, assignment and retention work never runs on a member's personal link;
    // its windows and purge belong to the personal path (phase 34).
    if (l.mode === "personal") return;
    if (l.writer && l.leaseUntil && Date.parse(l.leaseUntil) <= Date.now()) {
      await invalidate(tx, core, l.id);
      const resume =
        c &&
        (l.status === "connected" || l.status === "syncing") &&
        l.claimed &&
        l.fingerprint &&
        l.verifiedAt &&
        l.riskAt &&
        l.riskBy &&
        l.retentionBy &&
        l.retentionAt &&
        l.retentionDays &&
        l.retentionRevision &&
        l.retentionRevision <= l.revision &&
        (l.provider === "telegram"
          ? core.env.OCW_MESSAGING_TELEGRAM === "on"
          : c.whatsapp && l.keyRevision > 0) &&
        (await mayManageLink(tx, d.perms, l.id, l.riskBy));
      const gap = l.reason === "history_gap";
      l = await changeLink(tx, l, {
        ...fence(l),
        status: "attention",
        reason: "lease_expired",
        automatic: false,
        revision: l.revision + 1,
      });
      if (c && resume) {
        const lease = await acquireLease(tx, l, "syncing");
        const { id, provider, revision } = l;
        l = await changeLink(tx, l, { enabled: provider === "telegram", reason: gap ? "history_gap" : null });
        tenantOf(tx).afterCommit(async () => {
          await c.stop(id, false);
          if (provider === "telegram") c.telegram(lease);
          else await c.whatsapp?.start(lease, revision);
        });
      }
      await core.audit.record(tx, {
        action: resume ? "messaging.resumed" : "messaging.lease_expired",
        resourceType: "messaging_link",
        resourceId: l.id,
      });
    }
    const expired = await tx
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.linkId, l.id), isNotNull(messages.body), lte(messages.expiresAt, sql`now()`)))
      .orderBy(messages.expiresAt)
      .limit(256);
    if (expired.length) {
      const ids = expired.map((e) => e.id);
      await tx.update(messages).set({ body: null }).where(inArray(messages.id, ids));
      await tx
        .update(deliveries)
        .set({ state: "cancelled" })
        .where(and(inArray(deliveries.messageId, ids), eq(deliveries.state, "queued")));
      await core.audit.record(tx, {
        action: "messaging.text_expired",
        resourceType: "messaging_link",
        resourceId: l.id,
      });
    }
    const stale = await tx
      .select()
      .from(threads)
      .where(
        and(
          eq(threads.linkId, l.id),
          isNotNull(threads.addressId),
          sql`not exists (select 1 from app.messaging_messages m where m.thread_id=${threads.id} and m.direction='in' and m.body is not null and m.expires_at>now())`,
        ),
      )
      .limit(64)
      .for("update");
    for (const t of stale)
      if (t.addressId) {
        await invalidate(tx, core, l.id, t.id);
        await changeThread(tx, t, { fresh: false, addressId: null, revision: t.revision + 1 });
        await core.secrets.remove(tx, t.addressId);
      }
    let cursor: string | undefined;
    for (;;) {
      const assignments: Thread[] = await tx
        .select()
        .from(threads)
        .where(
          and(
            eq(threads.linkId, l.id),
            isNotNull(threads.assignee),
            cursor ? gt(threads.id, cursor) : undefined,
          ),
        )
        .orderBy(threads.id)
        .limit(64);
      for (const t of assignments)
        if (t.assignee && !(await inboxAccess(tx, d.perms, l.id, t.assignee, true))) {
          await invalidate(tx, core, l.id, t.id);
          await notifyAssignment(
            tx,
            d,
            await changeThread(tx, t, {
              assignee: null,
              person: true,
              waiting: true,
              revision: t.revision + 1,
              reason: "assignment_removed",
            }),
          );
          await core.audit.record(tx, {
            action: "messaging.assignment_removed",
            resourceType: "messaging_thread",
            resourceId: t.id,
          });
        }
      cursor = assignments.at(-1)?.id;
      if (!cursor || assignments.length < 64) break;
    }
    await recoverTurns(tx, d, l);
    await recoverOutbox(tx, d, l);
  });
}
export function registerMaintenance(d: Deps, c: Connections) {
  const { core } = d;
  core.jobs.schedule("messaging.tick", "* * * * *");
  core.jobs.work("messaging.tick", async () => {
    const due = await core.db.pool.query<{ organization_id: string; link_id: string }>(
      "select organization_id,link_id from app.messaging_due($1)",
      [100],
    );
    for (const { organization_id: organizationId, link_id: linkId } of due.rows) {
      await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
        const [link] = await tx.select({ mode: links.mode }).from(links).where(eq(links.id, linkId));
        if (!link) return;
        // Personal links get only their lease expiry here (34-10 hand-off); their windows and purge run elsewhere.
        if (link.mode === "personal") {
          await expireStalePersonalLease(d, tx, linkId);
          return;
        }
        await core.jobs.sendInTx(tx, "messaging.maintain", { organizationId, linkId });
      });
    }
  });
  core.jobs.work("messaging.maintain", (data) => maintainAccount(core, data, c));
  // Phase 34: personal links have their own tick (retention purge, follow-up sync windows) and deactivation purge.
  registerPersonalMaintenance(d, c);
}
