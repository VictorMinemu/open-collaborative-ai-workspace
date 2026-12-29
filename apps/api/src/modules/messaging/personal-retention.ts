import { messagingLinks, messagingPersonal, type Tx, tenantOf } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import type { Deps } from "./access";
import { changeLink } from "./accounts";
import { clearCredentials } from "./credentials";
import { invalidate } from "./invalidate";
import { fence, lockLink } from "./leases";
import type { Connections } from "./link-lifecycle";
import { auditPersonalSent } from "./personal-send";
import { requestPersonalSync } from "./personal-state";
import { expirePersonalLease, syncableLink } from "./personal-window";

// Phase 34 (D-02, D-04, D-06): personal WhatsApp maintenance. Nothing is kept longer than the member's retention, even
// when nobody reads; drafts nobody sent lose their text; a follow-up gets a fresh sync window just before it runs. The
// tick runs without a user and reaches the owner-only tables only through the SECURITY DEFINER functions of plan 01,
// which return ids or counts. Jobs carry ids and a reason, never a chat, a number or text.

export const PERSONAL_TICK = "messaging.personal.tick" as const;

/** Runs `fn` with `app.user_id` set to `userId` ("" = user-less), then restores the previous value. */
async function asUser<T>(tx: Tx, userId: string, fn: () => Promise<T>): Promise<T> {
  const res = await tx.execute(sql`select current_setting('app.user_id', true) as uid`);
  const previous = String((res.rows[0] as { uid: string | null } | undefined)?.uid ?? "");
  if (previous === userId) return fn();
  await tx.execute(sql`select set_config('app.user_id', ${userId}, true)`);
  try {
    return await fn();
  } finally {
    await tx.execute(sql`select set_config('app.user_id', ${previous}, true)`);
  }
}

/**
 * Phase 34 review WR-01: drafts stuck before or during their one attempt (`app.settle_stale_personal_drafts`: unknown
 * after 5 minutes attempting, refused after 10 minutes queued), settled per organization in a user-less transaction,
 * each with one ids-only `messaging.personal_sent` audit (reason `stale`) in the same transaction. Never resent.
 */
export async function settleStalePersonalDrafts(d: Deps) {
  const { core } = d;
  const orgs = await core.db.pool.query<{ organization_id: string }>(
    "select organization_id from app.personal_stale_draft_orgs($1)",
    [1000],
  );
  let settled = 0;
  for (const { organization_id: organizationId } of orgs.rows) {
    try {
      settled += await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
        const { rows } = await tx.execute<{
          draft_id: string;
          owner_user_id: string;
          agent_id: string;
          attempt_id: string | null;
          outcome: "unknown" | "refused";
        }>(
          sql`select draft_id, owner_user_id, agent_id, attempt_id, outcome from app.settle_stale_personal_drafts()`,
        );
        for (const r of rows)
          await auditPersonalSent(
            core,
            tx,
            { id: r.draft_id, agentId: r.agent_id, ownerUserId: r.owner_user_id },
            r.attempt_id,
            r.outcome,
            "stale",
            true,
          );
        return rows.length;
      });
    } catch (e) {
      core.log.warn(
        { err: { name: (e as Error)?.name }, organizationId },
        "personal stale drafts not settled",
      );
    }
  }
  return { settled };
}

/** One minute of personal maintenance: the retention purge, then one sync job per due link, each in its own tenant. */
export async function runPersonalTick(d: Deps) {
  const { core } = d;
  await settleStalePersonalDrafts(d);
  const purged = await core.db.pool.query<{ messages: number; drafts: number }>(
    "select messages, drafts from app.purge_expired_personal_messages()",
  );
  const messages = Number(purged.rows[0]?.messages ?? 0),
    drafts = Number(purged.rows[0]?.drafts ?? 0);
  if (messages || drafts)
    core.log.info({ messages, drafts }, "personal WhatsApp text past its retention purged");
  const due = await core.db.pool.query<{ organization_id: string; link_id: string }>(
    "select organization_id, link_id from app.messaging_personal_due($1)",
    [100],
  );
  let synced = 0;
  for (const { organization_id: organizationId, link_id: linkId } of due.rows) {
    try {
      const sent = await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
        const [link] = await tx
          .select()
          .from(messagingLinks)
          .where(and(eq(messagingLinks.id, linkId), eq(messagingLinks.mode, "personal")));
        if (!link?.ownerUserId || !syncableLink(link)) return false;
        const owner = link.ownerUserId;
        // The settings row is owner-only: read whether history is pending through the owner's own lens.
        const pending = await asUser(tx, owner, async () => {
          const [p] = await tx
            .select({ history: messagingPersonal.historyState })
            .from(messagingPersonal)
            .where(eq(messagingPersonal.linkId, linkId));
          return p?.history === "pending";
        });
        await requestPersonalSync(d, tx, {
          organizationId,
          linkId,
          reason: pending ? "history" : "follow_up",
        });
        return true;
      });
      if (sent) synced++;
    } catch (e) {
      core.log.warn(
        { err: { name: (e as Error)?.name }, organizationId, linkId },
        "personal sync sweep failed",
      );
    }
  }
  return { messages, drafts, synced };
}

/**
 * Phase 34-15 (34-10 hand-off): fences one personal link whose lease expired with no worker renewing it (the API
 * restarted mid-pairing or mid-window), so a pairing never stays busy. Run user-less in the link's tenant; the org
 * tick's discovery (`app.messaging_due`, every link every 30 s) calls it for personal links. True when it fenced.
 */
export async function expireStalePersonalLease(d: Deps, tx: Tx, linkId: string) {
  const l = await lockLink(tx, linkId);
  if (l.mode !== "personal" || !l.writer || !l.leaseUntil || Date.parse(l.leaseUntil) > Date.now())
    return false;
  await expirePersonalLease(d, tx, l);
  return true;
}

/**
 * The deactivation purge (D-06), set as `core.personalWhatsAppPurge`. Runs in the deactivation transaction once the
 * member is marked deactivated: `app.purge_personal_whatsapp_of` deletes every chat, message (tombstones included),
 * cursor, draft, sender alias and sealed chat address of that member only, in the caller's organization only, and
 * returns their link. The link is then fenced and disconnected with its number released and its sealed credentials
 * removed. The departed owner can no longer act and the deciding admin never sees a personal link, so these writes,
 * scoped to that one link id, run user-less like the controller's. The returned `stop` logs the worker out after
 * commit. Audit: ids only.
 */
export function createPersonalPurge(d: Deps, c: Connections) {
  const { core } = d;
  return async (tx: Tx, targetUserId: string) => {
    const { organizationId } = tenantOf(tx);
    const res = await tx.execute(
      sql`select link_id from app.purge_personal_whatsapp_of(${organizationId}::uuid, ${targetUserId}::uuid)`,
    );
    const linkId = (res.rows[0] as { link_id: string } | undefined)?.link_id ?? null;
    if (!linkId) return { linkId: null, async stop() {} };
    await asUser(tx, "", async () => {
      const l = await lockLink(tx, linkId);
      if (l.mode !== "personal" || l.ownerUserId !== targetUserId)
        throw new Error("Not the member's personal link");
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
    });
    await core.audit.record(tx, {
      action: "messaging.personal_purged",
      resourceType: "messaging_link",
      resourceId: linkId,
      metadata: { userId: targetUserId },
    });
    return {
      linkId,
      async stop() {
        c.frames.cancel(linkId);
        await c.stop(linkId, true).catch(() => false);
      },
    };
  };
}

/** Registered from `registerMaintenance`: the minute tick of personal WhatsApp and the deactivation purge hook. */
export function registerPersonalMaintenance(d: Deps, c: Connections) {
  d.core.jobs.schedule(PERSONAL_TICK, "* * * * *");
  d.core.jobs.work(PERSONAL_TICK, async () => {
    await runPersonalTick(d);
  });
  d.core.personalWhatsAppPurge = createPersonalPurge(d, c);
}
