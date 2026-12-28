import { messagingLinks, messagingPersonal, type Tx } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import type { Deps } from "./access";
import type { Connections } from "./link-lifecycle";
import { requestPersonalSync } from "./personal-state";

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

/** One minute of personal maintenance: the retention purge, then one sync job per due link, each in its own tenant. */
export async function runPersonalTick(d: Deps) {
  const { core } = d;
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
          .select({ owner: messagingLinks.ownerUserId, status: messagingLinks.status })
          .from(messagingLinks)
          .where(and(eq(messagingLinks.id, linkId), eq(messagingLinks.mode, "personal")));
        if (!link?.owner || link.status !== "connected") return false;
        const owner = link.owner;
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

/** Registered from `registerMaintenance`: the minute tick of personal WhatsApp. */
export function registerPersonalMaintenance(d: Deps, _c: Connections) {
  d.core.jobs.schedule(PERSONAL_TICK, "* * * * *");
  d.core.jobs.work(PERSONAL_TICK, async () => {
    await runPersonalTick(d);
  });
}
