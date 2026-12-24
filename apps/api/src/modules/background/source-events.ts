import type { FollowUpSource } from "@ocw/contracts";
import { followUps as F, backgroundOccurrences as Q, type Tx } from "@ocw/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { HttpError } from "../../lib/errors";
import type { JobData } from "../../lib/jobs";
import { followUpEvent } from "../automation";
import type { BackgroundDeps } from "./access";
import { advanceFollowUpClocks } from "./follow-up-clock";
import { ongoing, readAgreement } from "./follow-ups";
import { queueOccurrence, resolveActor } from "./occurrences";
import { prepareIncoming } from "./preparation";
import { resolveSource } from "./sources";

type Source = Exclude<FollowUpSource, { kind: "date" }>;
type Wake =
  | { kind: "event"; source: Source; eventId?: string }
  | { kind: "calendar" }
  | { kind: "pulse"; pulseId: string };
const isDue = (at: string | null, now: Date) => !!at && new Date(at) <= now;

/** A single agreement lock orders calendar, event and pulse selection. Sources
 * supply the latest fact, so delayed delivery cannot roll the cursor back.
 * Reminders are advanced only by their delivery transaction. */
export async function queueFollowUp(tx: Tx, deps: BackgroundDeps, id: string, now: Date, trigger: Wake) {
  const { row, review } = await readAgreement(tx, deps, id, true);
  if (!ongoing(row) || !row.confirmedAt) return null;
  const { source } = review.terms;
  const { agentId, revision, confirmedAt, nextReviewAt, nextReminderAt } = row;
  const calendar = isDue(nextReviewAt, now),
    reminder = isDue(nextReminderAt, now),
    pending = isDue(row.pendingAt, now);
  if (trigger.kind === "calendar" && !calendar && !reminder && !pending) return null;
  if (
    trigger.kind === "event" &&
    (source.kind === "date" || trigger.source.kind !== source.kind || source.id !== trigger.source.id)
  )
    return null;
  const fact = await resolveSource(tx, deps, agentId, source, {
    lock: true,
    now,
    followUpId: id,
    revision,
    since: confirmedAt,
  });
  const cursor = fact?.reference?.version ?? null;
  if (
    trigger.kind === "event" &&
    (!cursor || (trigger.eventId && cursor !== trigger.eventId) || cursor === row.lastCursor)
  )
    return null;
  if (trigger.kind === "pulse" && !fact) return null;
  const [inFlight] = await tx
    .select({ cursor: Q.sourceVersion })
    .from(Q)
    .where(and(eq(Q.followUpId, id), inArray(Q.state, ["queued", "claimed", "admitted"])));
  const clocks = calendar
    ? {
        nextReviewAt: advanceFollowUpClocks(review.terms, { nextReviewAt, nextReminderAt: null }, now)
          .nextReviewAt,
      }
    : {};
  if (inFlight) {
    const newer = cursor && cursor !== inFlight.cursor && cursor !== row.lastCursor;
    if (newer || calendar)
      await tx
        .update(F)
        .set({ ...clocks, ...(newer ? { pendingCursor: cursor, pendingAt: now.toISOString() } : {}) })
        .where(eq(F.id, id));
    return null;
  }
  const cause = calendar ? "calendar" : reminder ? "reminder" : pending ? "event" : trigger.kind;
  const scheduledAt =
    calendar && nextReviewAt
      ? new Date(nextReviewAt)
      : reminder && nextReminderAt
        ? new Date(nextReminderAt)
        : now;
  const slot =
    pending && row.pendingAt
      ? `retry:${new Date(row.pendingAt).toISOString()}`
      : cause === "event"
        ? `event:${cursor ?? row.pendingCursor}`
        : cause === "pulse" && trigger.kind === "pulse"
          ? `pulse:${trigger.pulseId}`
          : `${cause}:${scheduledAt.toISOString()}`;
  const occurrence = await queueOccurrence(
    tx,
    deps.core,
    { agentId, revision, followUpId: id, scheduledAt, cause, slot, sourceVersion: cursor },
    now,
  );
  if (occurrence)
    await tx
      .update(F)
      .set({ ...clocks, lastCursor: cursor ?? row.lastCursor, pendingAt: null, pendingCursor: null })
      .where(eq(F.id, id));
  return occurrence;
}

/** A tenant-only lookup yields opaque ids. Each matching agreement is then
 * re-authorized in its owner's transaction. One bounded page per job. */
export async function sourceEvent(deps: BackgroundDeps, data: JobData<"background.source">, now: Date) {
  if (data.kind === "coordination") return prepareIncoming(deps, data);
  const { core } = deps,
    { organizationId, after } = data;
  const page = await core.db.withTenant({ organizationId }, async (tx) => {
    const source: Source | null =
      data.kind === "board" ? { kind: "board", id: data.messageId } : await followUpEvent(tx, data.eventId);
    if (!source) return null;
    const { rows } = await tx.execute<{ id: string }>(
      sql`select * from app.background_source(${source.kind},${source.id},${after ?? null})`,
    );
    if (rows.length === 100) {
      const last = rows.at(-1);
      if (last) await core.jobs.sendInTx(tx, "background.source", { ...data, after: last.id });
    }
    return { source, rows };
  });
  if (!page) return;
  let failed = false;
  for (const { id } of page.rows) {
    try {
      const owner = await resolveActor(core, organizationId, "follow_up", id);
      if (owner)
        await core.db.withTenant(owner, (tx) =>
          queueFollowUp(tx, deps, id, now, {
            kind: "event",
            source: page.source,
            ...(data.kind === "event" ? { eventId: data.eventId } : {}),
          }),
        );
    } catch (error) {
      if (error instanceof HttpError && (error.statusCode === 404 || error.statusCode === 403)) continue;
      failed = true;
    }
  }
  if (failed) throw new Error("Follow-up event delivery interrupted");
}
