import { MeetingDraft, MeetingDraftList, type MeetingMinutes, minutesForRanges } from "@ocw/contracts";
import {
  usageAttempts as attempts,
  meetingDrafts as drafts,
  meetingIntakes as intakes,
  type Tx,
} from "@ocw/db";
import { and, desc, eq, gt, sql } from "drizzle-orm";
import { badRequest, conflict, HttpError, notFound } from "../../lib/errors";
import type { Viewer } from "./audio";
import type { MeetingInference } from "./inference";
import { authorizeIntake, type MeetingIntake, sourceOf } from "./minutes";
import { verifyRecording } from "./recordings";

const fresh = () => gt(intakes.expiresAt, sql`clock_timestamp()`);
const current = () => gt(drafts.expiresAt, sql`clock_timestamp()`);
export const staleDraft = () =>
  conflict("The draft changed. Open the current version before continuing.", "meeting_draft_changed");
function checked(document: unknown, count: number | null): MeetingMinutes {
  if (count) {
    const parsed = minutesForRanges(count).safeParse(document);
    if (parsed.success) return parsed.data;
  }
  throw badRequest("Check the cited source ranges.", "meeting_citation_invalid");
}
function present(row: typeof drafts.$inferSelect, intake: MeetingIntake) {
  return MeetingDraft.parse({
    id: row.id,
    revision: row.revision,
    source: intake.source,
    updatedAt: new Date(row.updatedAt).toISOString(),
    document: checked(row.document, intake.rangeCount),
    rangeCount: intake.rangeCount,
    expiresAt: new Date(row.expiresAt).toISOString(),
  });
}
async function sourceCurrent(ctx: MeetingInference, viewer: Viewer, row: MeetingIntake) {
  if (row.source === "recording") await verifyRecording(ctx.core, viewer, sourceOf(row));
}

async function withReview<T>(
  ctx: MeetingInference,
  viewer: Viewer,
  proof: string,
  use: (tx: Tx, row: MeetingIntake) => Promise<T>,
) {
  const { core } = ctx;
  const bind = and(eq(intakes.reviewKey, proof), eq(intakes.loginId, viewer.sessionId), fresh());
  const before = await core.db.withTenant(viewer, async (tx) => {
    const [row] = await tx.select().from(intakes).where(bind).limit(1);
    if (!row) throw notFound();
    if (row.state !== "review") throw staleDraft();
    await authorizeIntake(ctx, tx, viewer, row);
    return row;
  });
  await sourceCurrent(ctx, viewer, before);
  return core.db.withTenant(viewer, async (tx) => {
    const [row] = await tx
      .select()
      .from(intakes)
      .where(and(bind, eq(intakes.id, before.id)))
      .for("update");
    if (!row) throw notFound();
    if (row.state !== "review" || !row.attemptId) throw staleDraft();
    if (
      row.attemptId !== before.attemptId ||
      row.revision !== before.revision ||
      row.sourceVersion !== before.sourceVersion ||
      row.externalId !== before.externalId ||
      row.connectionId !== before.connectionId
    )
      throw notFound();
    await authorizeIntake(ctx, tx, viewer, row);
    const [paid] = await tx
      .select({ id: attempts.id })
      .from(attempts)
      .where(
        and(
          eq(attempts.id, row.attemptId),
          eq(attempts.producer, "meeting_minutes"),
          eq(attempts.grantId, row.id),
          eq(attempts.state, "settled"),
        ),
      );
    if (!paid) throw notFound();
    return use(tx, row);
  });
}
export async function reviewStatus(ctx: MeetingInference, viewer: Viewer, proof: string) {
  try {
    return await withReview(ctx, viewer, proof, async (_tx, row) => ({
      expiresAt: new Date(row.expiresAt).toISOString(),
    }));
  } catch (error) {
    if (error instanceof HttpError) throw notFound();
    throw error;
  }
}
export async function saveReviewedDraft(
  ctx: MeetingInference,
  viewer: Viewer,
  proof: string,
  document: MeetingMinutes,
) {
  const { core } = ctx;
  return withReview(ctx, viewer, proof, async (tx, row) => {
    const [saved] = await tx
      .insert(drafts)
      .values({
        organizationId: viewer.organizationId,
        ownerUserId: viewer.userId,
        intakeId: row.id,
        document: checked(document, row.rangeCount),
      })
      .returning();
    if (!saved) throw staleDraft();
    await tx
      .update(intakes)
      .set({ state: "saved", expiresAt: saved.expiresAt })
      .where(eq(intakes.id, row.id));
    await core.audit.record(tx, {
      action: "meeting.draft_saved",
      resourceType: "meeting_draft",
      resourceId: saved.id,
    });
    return present(saved, row);
  });
}

/** Read live provider metadata without holding a DB connection. Recheck the
 * credential epoch and subject again in the transaction acting on the draft.
 * Every mutation takes the parent before its children, including deletion. */
export async function withDraft<T>(
  ctx: MeetingInference,
  viewer: Viewer,
  id: string,
  use: (tx: Tx, draft: MeetingDraft, intake: MeetingIntake) => Promise<T>,
) {
  const { core } = ctx;
  const match = and(eq(drafts.id, id), current());
  const available = and(eq(intakes.state, "saved"), fresh());
  const before = await core.db.withTenant(viewer, async (tx) => {
    const [found] = await tx
      .select({ row: intakes })
      .from(intakes)
      .innerJoin(drafts, eq(drafts.intakeId, intakes.id))
      .where(and(match, available))
      .limit(1);
    if (!found) throw notFound();
    await authorizeIntake(ctx, tx, viewer, found.row);
    return found.row;
  });
  try {
    await sourceCurrent(ctx, viewer, before);
  } catch {
    throw notFound();
  }
  return core.db.withTenant(viewer, async (tx) => {
    const [row] = await tx
      .select()
      .from(intakes)
      .where(and(available, eq(intakes.id, before.id)))
      .for("update");
    if (
      !row ||
      row.revision !== before.revision ||
      row.sourceVersion !== before.sourceVersion ||
      row.externalId !== before.externalId ||
      row.connectionId !== before.connectionId ||
      row.attemptId !== before.attemptId
    )
      throw notFound();
    await authorizeIntake(ctx, tx, viewer, row);
    const [doc] = await tx
      .select()
      .from(drafts)
      .where(and(match, eq(drafts.intakeId, row.id)))
      .for("update");
    if (!doc) throw notFound();
    return use(tx, present(doc, row), row);
  });
}
export async function listDrafts(ctx: MeetingInference, viewer: Viewer) {
  const ids = await ctx.core.db.withTenant(viewer, (tx) =>
    tx
      .select({ id: drafts.id })
      .from(drafts)
      .where(current())
      .orderBy(desc(drafts.updatedAt), desc(drafts.id))
      .limit(50),
  );
  const items = [];
  for (const { id } of ids) {
    try {
      const draft = await withDraft(ctx, viewer, id, async (_tx, d) => d);
      const { source, updatedAt, expiresAt, revision } = draft;
      const title = Array.from(draft.document.summary[0]!.text).slice(0, 100).join("");
      items.push({ id, source, updatedAt, expiresAt, revision, title });
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
    }
  }
  return MeetingDraftList.parse({ items });
}

export async function updateDraft(
  ctx: MeetingInference,
  viewer: Viewer,
  id: string,
  revision: number,
  document: MeetingMinutes,
) {
  return withDraft(ctx, viewer, id, async (tx, draft, intake) => {
    if (draft.revision !== revision) throw staleDraft();
    const [saved] = await tx
      .update(drafts)
      .set({ document: checked(document, intake.rangeCount), revision: revision + 1, updatedAt: sql`now()` })
      .where(and(eq(drafts.id, id), eq(drafts.revision, revision), current()))
      .returning();
    if (!saved) throw staleDraft();
    await ctx.core.audit.record(tx, {
      action: "meeting.draft_updated",
      resourceType: "meeting_draft",
      resourceId: id,
    });
    return present(saved, intake);
  });
}
export async function deleteDraft(ctx: MeetingInference, viewer: Viewer, id: string, revision: number) {
  await withDraft(ctx, viewer, id, async (tx, draft, intake) => {
    if (draft.revision !== revision) throw staleDraft();
    await tx.delete(intakes).where(eq(intakes.id, intake.id));
    await ctx.core.audit.record(tx, {
      action: "meeting.draft_deleted",
      resourceType: "meeting_draft",
      resourceId: id,
    });
  });
}
