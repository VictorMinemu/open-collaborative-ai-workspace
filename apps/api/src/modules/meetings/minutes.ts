import { minutesForRanges } from "@ocw/contracts";
import { HttpError } from "../../lib/errors";

export function parseMinutes(text: string, count: number) {
  if (Buffer.byteLength(text) <= 65536) {
    try {
      const parsed = minutesForRanges(count).safeParse(JSON.parse(text));
      if (parsed.success) return parsed.data;
    } catch {
      /* Do not propagate the provider's text or its JSON errors. */
    }
  }
  throw new HttpError(
    422,
    "meeting_invalid_output",
    "The response could not be verified. Review the source before trying again.",
  );
}

import { randomUUID } from "node:crypto";
import {
  type GenerateMinutes,
  type MeetingRange,
  MeetingReview,
  type MeetingSource,
  type RecordingSelection,
} from "@ocw/contracts";
import { meetingIntakes as intakes, type Tx } from "@ocw/db";
import { and, eq, gt, sql } from "drizzle-orm";
import { conflict, notFound } from "../../lib/errors";
import { meetingSource } from "../connectors";
import { orgResource } from "../organization";
import { audioRanges, type Viewer } from "./audio";
import {
  abandonMeetingCall,
  claimMeetingCall,
  currentPrincipal,
  type MeetingInference,
  runMeetingCall,
} from "./inference";
import { readSelectedTranscript, verifyRecording } from "./recordings";

export type MeetingIntake = typeof intakes.$inferSelect;
export function sourceOf(row: MeetingIntake): RecordingSelection {
  if (!row.serverId || !row.connectionId || !row.sourceVersion || !row.externalId || !row.revision)
    throw notFound();
  return {
    serverId: row.serverId,
    account: "account:" + row.connectionId,
    version: row.sourceVersion,
    id: row.externalId,
    revision: row.revision,
  };
}
function bindingOf(s: RecordingSelection): MeetingSource {
  return { serverId: s.serverId, account: s.account, version: s.version };
}

export async function authorizeIntake(ctx: MeetingInference, tx: Tx, viewer: Viewer, row: MeetingIntake) {
  await currentPrincipal(ctx, tx, viewer);
  if (row.source === "recording") {
    await meetingSource(ctx.core, viewer).assertAccess(tx, bindingOf(sourceOf(row)), "recording");
  } else if (
    !(await ctx.perms.decide(tx, { kind: "user", userId: viewer.userId }, "dictation.use", orgResource()))
      .allowed
  )
    throw notFound();
}

export async function generateMinutes(
  ctx: MeetingInference,
  viewer: Viewer,
  input: GenerateMinutes,
  signal: AbortSignal,
) {
  const { core } = ctx;
  const { userId, sessionId, organizationId } = viewer;
  const recording = input.source === "recording" ? input.recording : null;
  const doReview = async (ranges?: MeetingRange[]) => {
    signal.throwIfAborted();
    const id = input.source === "audio" ? input.audio.id : randomUUID();
    const selected = and(
      eq(intakes.id, id),
      eq(intakes.loginId, sessionId),
      gt(intakes.expiresAt, sql`now()`),
    );
    const running = and(selected, eq(intakes.state, "generating"));
    const opened = await core.db.withTenant(viewer, async (tx) => {
      if (recording)
        await tx.insert(intakes).values({
          id,
          organizationId,
          ownerUserId: userId,
          loginId: sessionId,
          source: "recording",
          connectionId: recording.account.slice(8),
          serverId: recording.serverId,
          sourceVersion: recording.version,
          externalId: recording.id,
          revision: recording.revision,
          expiresAt: sql`now()+interval '15 minutes'`,
        });
      const [row] = await tx
        .select()
        .from(intakes)
        .where(and(selected, eq(intakes.state, "open")))
        .for("update");
      if (!row || row.source !== input.source)
        throw conflict("The recording is no longer ready.", "meeting_changed");
      await authorizeIntake(ctx, tx, viewer, row);
      const evidence = input.source === "audio" ? await audioRanges(tx, viewer, input.audio) : ranges;
      if (!evidence) throw notFound();
      const call = await claimMeetingCall(ctx, tx, {
        owner: viewer,
        purpose: "meeting_minutes",
        grantId: id,
        requestId: input.requestId,
        model: input.model,
        ranges: evidence,
        authorize: async (tx) => {
          const [fresh] = await tx.select().from(intakes).where(running).for("share");
          if (!fresh) throw notFound();
          await authorizeIntake(ctx, tx, viewer, fresh);
        },
      });
      await tx
        .update(intakes)
        .set({ state: "generating", rangeCount: evidence.length, attemptId: call.billing.first.id })
        .where(eq(intakes.id, id));
      return { call, evidence };
    });
    const { call, evidence } = opened;
    const same = and(running, eq(intakes.attemptId, call.billing.first.id));
    try {
      const document = parseMinutes(await runMeetingCall(call, evidence, signal), evidence.length);
      if (recording) await verifyRecording(core, viewer, recording);
      signal.throwIfAborted();
      return await core.db.withTenant(viewer, async (tx) => {
        const [row] = await tx.select().from(intakes).where(same).for("update");
        if (!row) throw notFound();
        await authorizeIntake(ctx, tx, viewer, row);
        signal.throwIfAborted();
        const proof = randomUUID();
        const [review] = await tx
          .update(intakes)
          .set({
            state: "review",
            reviewKey: proof,
            expiresAt: sql`least(now()+interval '15 minutes',${intakes.createdAt}+interval '3 hours')`,
          })
          .where(same)
          .returning();
        if (!review) throw notFound();
        return MeetingReview.parse({
          proof,
          document,
          rangeCount: evidence.length,
          expiresAt: new Date(review.expiresAt).toISOString(),
        });
      });
    } catch (error) {
      await abandonMeetingCall(core, call);
      // A new charge requires a new explicit request. No transcript, partial answer or error is retained.
      await core.db.withTenant(viewer, async (tx) => {
        if (recording) await tx.delete(intakes).where(same);
        else await tx.update(intakes).set({ state: "open", rangeCount: null, attemptId: null }).where(same);
      });
      if (error instanceof HttpError) throw error;
      throw new HttpError(
        503,
        "meeting_generation_failed",
        "The meeting notes could not be prepared. Review the source before trying again.",
      );
    } finally {
      evidence.length = 0;
    }
  };
  return recording ? readSelectedTranscript(core, viewer, recording, doReview) : doReview();
}
