import {
  AudioIntake,
  type AudioSubmission,
  DictationEngine,
  MEETING_AUDIO,
  type MeetingRange,
  MeetingRanges,
} from "@ocw/contracts";
import { meetingIntakes as intakes, meetingSegments as segments, type Tx } from "@ocw/db";
import { and, asc, eq, gt, lt, ne, sql } from "drizzle-orm";
import type { AuthContext, Core } from "../../core";
import { conflict, notFound } from "../../lib/errors";

export type Viewer = Pick<AuthContext, "organizationId" | "userId" | "sessionId">;
type Claim = { id: string; part: number; requestKey: string; replace?: string };
const unavailable = () => notFound("This recording is unavailable. Select it again.", "meeting_unavailable");
const stale = () =>
  conflict("Check the current part and confirm before processing it again.", "meeting_segment_changed");
const lifetime = sql`least(now()+interval '15 minutes',${intakes.createdAt}+interval '3 hours')`;
const current = (viewer: Viewer, id: string) =>
  and(
    eq(intakes.id, id),
    eq(intakes.source, "audio"),
    eq(intakes.loginId, viewer.sessionId),
    eq(intakes.state, "open"),
    gt(intakes.expiresAt, sql`now()`),
    gt(intakes.createdAt, sql`now()-interval '3 hours'`),
  );

async function intake(tx: Tx, viewer: Viewer, id: string) {
  const [row] = await tx.select().from(intakes).where(current(viewer, id)).for("update");
  if (!row?.totalFrames) throw unavailable();
  return row;
}
async function parts(tx: Tx, id: string) {
  // Slot lifetime exceeds the provider's hard deadline. A lost server callback can only become uncertain.
  await tx
    .update(segments)
    .set({ state: "uncertain" })
    .where(
      and(
        eq(segments.intakeId, id),
        eq(segments.state, "processing"),
        lt(segments.createdAt, sql`now()-interval '3 minutes'`),
      ),
    );
  return tx
    .select()
    .from(segments)
    .where(and(eq(segments.intakeId, id), ne(segments.state, "replaced")))
    .orderBy(asc(segments.part));
}
export async function audioStatus(tx: Tx, viewer: Viewer, id: string) {
  const row = await intake(tx, viewer, id);
  const live = await parts(tx, id);
  return AudioIntake.parse({
    id,
    engine: row.engine,
    expiresAt: new Date(row.expiresAt).toISOString(),
    totalFrames: row.totalFrames,
    frames: row.frames,
    segments: live.map(({ requestKey, frames, part, state }) => ({ requestKey, frames, part, state })),
  });
}
export async function openAudio(tx: Tx, core: Core, viewer: Viewer, engine: string, totalFrames: number) {
  const [row] = await tx
    .insert(intakes)
    .values({
      organizationId: viewer.organizationId,
      ownerUserId: viewer.userId,
      loginId: viewer.sessionId,
      source: "audio",
      totalFrames,
      engine: DictationEngine.parse(engine),
      expiresAt: sql`now()+interval '15 minutes'`,
    })
    .returning({ id: intakes.id });
  if (!row) throw unavailable();
  await core.audit.record(tx, {
    action: "meeting.audio_opened",
    resourceType: "meeting_intake",
    resourceId: row.id,
  });
  return audioStatus(tx, viewer, row.id);
}
export async function discardAudio(tx: Tx, core: Core, viewer: Viewer, id: string) {
  const [row] = await tx
    .delete(intakes)
    .where(
      and(
        eq(intakes.id, id),
        eq(intakes.source, "audio"),
        eq(intakes.loginId, viewer.sessionId),
        ne(intakes.state, "saved"),
      ),
    )
    .returning({ id: intakes.id });
  if (!row) throw unavailable();
  await core.audit.record(tx, {
    action: "meeting.audio_cancelled",
    resourceType: "meeting_intake",
    resourceId: id,
  });
}

function validatePart(status: AudioIntake, { part, requestKey, replace }: Claim) {
  const existing = status.segments[part];
  const last = status.segments.at(-1);
  if (status.segments.some((p) => p.requestKey === requestKey) || part >= MEETING_AUDIO.parts) throw stale();
  if (existing) {
    // Only the last unacknowledged response may be replaced. Its exact previous key is the explicit charge confirmation.
    if (!replace || replace !== existing.requestKey || existing !== last || existing.state === "processing")
      throw stale();
  } else if (
    replace ||
    part !== status.segments.length ||
    (last && last.state !== "accepted") ||
    status.frames >= status.totalFrames
  )
    throw stale();
  return existing;
}
export async function checkSegment(tx: Tx, viewer: Viewer, claim: Claim) {
  const status = await audioStatus(tx, viewer, claim.id);
  validatePart(status, claim);
  return status.engine;
}
export async function claimSegment(tx: Tx, viewer: Viewer, claim: Claim, frames: number) {
  const status = await audioStatus(tx, viewer, claim.id);
  const prior = validatePart(status, claim);
  const { part, id, requestKey } = claim;
  const previous = await tx
    .select({ key: segments.requestKey, attempt: segments.attempt, part: segments.part })
    .from(segments)
    .where(eq(segments.intakeId, id));
  if (previous.some((p) => p.key === requestKey)) throw stale();
  const attempt = 1 + previous.filter((p) => p.part === part).length;
  const kept = status.frames - (prior?.state === "accepted" ? prior.frames : 0);
  if (
    frames + kept > status.totalFrames ||
    frames + kept + (MEETING_AUDIO.parts - part - 1) * MEETING_AUDIO.partFrames < status.totalFrames ||
    (prior && frames !== prior.frames) ||
    attempt > 32767
  )
    throw stale();
  if (prior) {
    await tx
      .update(segments)
      .set({ state: "replaced" })
      .where(and(eq(segments.intakeId, id), eq(segments.requestKey, prior.requestKey)));
  }
  await tx
    .update(intakes)
    .set({ frames: kept, segments: part, expiresAt: lifetime })
    .where(eq(intakes.id, id));
  await tx.insert(segments).values({
    organizationId: viewer.organizationId,
    ownerUserId: viewer.userId,
    intakeId: id,
    part,
    requestKey,
    attempt,
    state: "processing",
    frames,
  });
}
export async function settleSegment(
  tx: Tx,
  viewer: Viewer,
  claim: Claim,
  receiptId: string,
  accepted: boolean,
) {
  const [live] = await tx.select().from(intakes).where(current(viewer, claim.id)).for("update");
  if (!live || live.segments !== claim.part) return false;
  const [result] = await tx
    .update(segments)
    .set({ state: accepted ? "accepted" : "failed", receiptId })
    .where(
      and(
        eq(segments.intakeId, live.id),
        eq(segments.requestKey, claim.requestKey),
        eq(segments.state, "processing"),
      ),
    )
    .returning({ frames: segments.frames });
  if (!result) return false;
  if (accepted)
    await tx
      .update(intakes)
      .set({ frames: live.frames + result.frames, segments: live.segments + 1, expiresAt: lifetime })
      .where(eq(intakes.id, live.id));
  return true;
}

/** The owner may edit the transient words. Only the database receipts determine sequence, duration and charge. */
export async function audioRanges(tx: Tx, viewer: Viewer, input: AudioSubmission): Promise<MeetingRange[]> {
  const status = await audioStatus(tx, viewer, input.id);
  if (status.frames !== status.totalFrames || status.segments.length !== input.fragments.length)
    throw stale();
  let frames = 0;
  const ranges = input.fragments.map(({ requestKey, text }, i) => {
    const record = status.segments[i];
    if (record?.requestKey !== requestKey || record.part !== i || record.state !== "accepted") throw stale();
    const startMs = Math.floor(frames / 16);
    frames += record.frames;
    return { id: "r" + (i + 1), startMs, endMs: Math.ceil(frames / 16), text };
  });
  if (frames !== status.totalFrames) throw stale();
  const parsed = MeetingRanges.safeParse(ranges);
  if (!parsed.success) throw stale();
  return parsed.data;
}
