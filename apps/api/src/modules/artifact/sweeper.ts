import { attachments, type Tx } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import type { AttachmentRow } from "./model";
import { ATTACHMENT_PARTS, attachmentKey, type ObjectStorage } from "./storage";

export const SWEEP_INTERVAL_MS = 10 * 60_000;
const SWEEP_BATCH = 200;
/** Any constant shared by every API process; only one of them sweeps at a time. */
const SWEEP_LOCK_KEY = 0x0c3a_0404;

/**
 * One attachment's purge, shared by the sweeper and `purgeAttachment` (07.21-14: an imported workbook once applied or
 * discarded): the row is locked unless already purged, every stored part is deleted, then `purged_at` is set. Runs in
 * the caller's tenant transaction (a user-less one: the row is re-checked under RLS); false when it was already purged
 * or is not visible. A storage failure throws, so the row keeps `purged_at` null.
 */
export async function purgeAttachmentRow(
  tx: Tx,
  storage: ObjectStorage,
  row: Pick<AttachmentRow, "id" | "organizationId" | "conversationId">,
  at: Date,
): Promise<boolean> {
  const [locked] = await tx
    .select({ id: attachments.id })
    .from(attachments)
    .where(and(eq(attachments.id, row.id), isNull(attachments.purgedAt)))
    .for("update");
  if (!locked) return false;
  await storage.remove(
    ATTACHMENT_PARTS.map((p) => attachmentKey(row.organizationId, row.conversationId, row.id, p)),
  );
  await tx.update(attachments).set({ purgedAt: at.toISOString() }).where(eq(attachments.id, row.id));
  return true;
}

/** One candidate of `app.due_attachment_sweeps` (ids only). */
export interface DueAttachment {
  id: string;
  organization_id: string;
  conversation_id: string;
}

/**
 * The due rule of `app.due_attachment_sweeps` (packages/db/sql/post-migrate.sql, the selector), re-checked on one row
 * under its lock: abandoned uploads (pending or rejected for 24 h), files deleted 30 days ago, and server-made copies
 * nobody sent (ready, no message, no Work Zone prompt, 24 h old; 07.25 D-33). Keep both in step.
 */
const stillDue = (at: Date) => {
  const now = sql`${at.toISOString()}::timestamptz`;
  return sql`(
    (${attachments.status} in ('pending', 'rejected') and ${attachments.createdAt} < ${now} - interval '24 hours')
    or (${attachments.status} = 'deleted'
        and coalesce(${attachments.deletedAt}, ${attachments.createdAt}) < ${now} - interval '30 days')
    or (${attachments.status} = 'ready' and ${attachments.copiedFromKind} is not null
        and ${attachments.messageId} is null and ${attachments.workPromptId} is null
        and ${attachments.createdAt} < ${now} - interval '24 hours')
  )`;
};

/**
 * The sweeper's per-row step (07.25 D-33): in the row's own organization's tenant transaction, the row is locked only
 * while it is still due, then purged (`purgeAttachmentRow`). A copy linked to a message (or a pending upload completed)
 * after the pass selected it is no longer due and is skipped: linking takes the same row lock, so the two serialize.
 * True when the row was purged.
 */
export async function sweepDueAttachment(
  core: Pick<Core, "db">,
  storage: ObjectStorage,
  row: DueAttachment,
  at: Date,
): Promise<boolean> {
  return core.db.withTenant({ organizationId: row.organization_id }, async (tx) => {
    const [due] = await tx
      .select({ id: attachments.id })
      .from(attachments)
      .where(and(eq(attachments.id, row.id), isNull(attachments.purgedAt), stillDue(at)))
      .for("update");
    if (!due) return false;
    return purgeAttachmentRow(
      tx,
      storage,
      { id: row.id, organizationId: row.organization_id, conversationId: row.conversation_id },
      at,
    );
  });
}

export interface AttachmentSweeper {
  /** One pass; returns how many attachments were purged (0 when another process holds the lock). */
  runOnce(): Promise<number>;
  start(): void;
  stop(): void;
}

/**
 * Deletes the stored objects of abandoned uploads (pending or rejected for 24 h), of attachments whose message
 * was deleted 30 days ago and of server-made copies nobody sent within 24 h (07.25 D-33), then sets `purged_at`.
 * Candidates come from the SECURITY DEFINER `app.due_attachment_sweeps` (ids only, like the other pre-tenant lookups);
 * every change happens in its own organization's `withTenant` transaction, where the row is re-checked under RLS and
 * under its lock (`sweepDueAttachment`).
 */
export function createAttachmentSweeper(
  core: Core,
  storage: ObjectStorage,
  opts: { now?: () => Date; intervalMs?: number } = {},
): AttachmentSweeper {
  const now = opts.now ?? (() => new Date());
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<number> | null = null;

  async function sweep(): Promise<number> {
    const client = await core.db.pool.connect();
    try {
      const lock = await client.query<{ ok: boolean }>("select pg_try_advisory_lock($1) as ok", [
        SWEEP_LOCK_KEY,
      ]);
      if (!lock.rows[0]?.ok) return 0;
      try {
        const at = now();
        const due = await client.query<DueAttachment>(
          "select id, organization_id, conversation_id from app.due_attachment_sweeps($1, $2)",
          [SWEEP_BATCH, at.toISOString()],
        );
        let purged = 0;
        for (const row of due.rows) {
          try {
            if (await sweepDueAttachment(core, storage, row, at)) purged++;
          } catch (err) {
            core.log.warn(
              { attachmentId: row.id, err: { name: (err as Error)?.name } },
              "attachment sweep failed",
            );
          }
        }
        return purged;
      } finally {
        await client.query("select pg_advisory_unlock($1)", [SWEEP_LOCK_KEY]);
      }
    } finally {
      client.release();
    }
  }

  function runOnce(): Promise<number> {
    running ??= sweep().finally(() => {
      running = null;
    });
    return running;
  }

  return {
    runOnce,
    start() {
      if (timer) return;
      timer = setInterval(() => {
        runOnce().catch((err: Error) =>
          core.log.warn(
            { err: { name: err?.name, message: err?.message } },
            "attachment sweeper pass failed",
          ),
        );
      }, opts.intervalMs ?? SWEEP_INTERVAL_MS);
      timer.unref();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
