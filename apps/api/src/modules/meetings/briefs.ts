import { randomUUID } from "node:crypto";
import {
  type BriefSource,
  BriefSources,
  type BriefView,
  briefForSources,
  type GenerateBrief,
  type MeetingRange,
  modelRefKey,
} from "@ocw/contracts";
import { meetingClaims as claims, meetingOccurrences as occurrences, type Tx } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import { createEmbeddingsClient } from "../../lib/embeddings";
import { conflict, HttpError, notFound } from "../../lib/errors";
import { type MeetingEvidence, meetingEvidence, meetingEvidenceCurrent, prepareEmbedding } from "../search";
import { type MeetingFence, refreshEvent } from "./calendar";
import {
  type CurrentEvent,
  changed,
  cleared,
  effective,
  instant,
  lockCurrentEvent,
  presentOccurrence,
} from "./calendar-state";
import {
  abandonMeetingCall,
  claimMeetingCall,
  currentPrincipal,
  type MeetingInference,
  type Owner,
  runMeetingCall,
} from "./inference";
import { briefDeadline } from "./occurrence";
import { reminderMatches } from "./reminders";

function references(sources: BriefSource[]) {
  return sources.filter((s): s is Exclude<BriefSource, { kind: "event" }> => s.kind !== "event");
}
function isDue({ calendar, row }: CurrentEvent, at: Date) {
  return (
    effective(calendar, row).prepare &&
    row.prepareAt !== null &&
    row.startsAt !== null &&
    Date.parse(row.prepareAt) <= at.getTime() &&
    at.getTime() < Date.parse(row.startsAt)
  );
}
function output(text: string, sources: BriefSource[]) {
  if (Buffer.byteLength(text) <= 65536) {
    try {
      const parsed = briefForSources(sources).safeParse(JSON.parse(text));
      if (parsed.success) return parsed.data;
    } catch {
      /* Never return provider data or parsing details. */
    }
  }
  throw new HttpError(422, "meeting_invalid_output", "Review the meeting sources before trying again.");
}
function passages(snapshot: CurrentEvent, evidence: MeetingEvidence[]) {
  const { row, event } = snapshot;
  const range = (index: number, text: string): MeetingRange => ({
    id: "r" + (index + 1),
    startMs: index,
    endMs: index + 1,
    text,
  });
  const fields = JSON.stringify({
    title: event.title,
    start: instant(row.startsAt),
    date: "date" in event ? event.date : undefined,
    zone: "zone" in event ? event.zone : undefined,
    organizer: event.organizer,
    attendees: event.attendees?.slice(0, 20),
  });
  const sources: BriefSource[] = [{ kind: "event", citation: "r1", revision: row.revision }];
  const ranges = [range(0, fields)];
  for (const { text, ...ref } of evidence) {
    const r = range(ranges.length, text);
    ranges.push(r);
    sources.push({ ...ref, citation: r.id });
  }
  return { sources: BriefSources.parse(sources), ranges };
}

/** Delivery is an independent access check, including every supporting
 * message or card. Never show stale prose with just a missing citation. */
async function briefOf(
  ctx: MeetingInference,
  owner: Owner,
  tx: Tx,
  snapshot: CurrentEvent,
): Promise<BriefView> {
  const { row } = snapshot;
  if (row.cancelled) return { state: "unavailable" };
  if (!row.brief) {
    const [prior] = await tx
      .select({ id: claims.id })
      .from(claims)
      .where(
        and(
          eq(claims.occurrenceId, row.id),
          eq(claims.operation, "prepare"),
          eq(claims.revision, row.revision),
        ),
      )
      .limit(1);
    return { state: prior ? "unavailable" : "empty" };
  }
  const refs = BriefSources.safeParse(row.references);
  const expiresAt = instant(row.briefUntil);
  if (
    refs.success &&
    refs.data[0]?.kind === "event" &&
    refs.data[0].revision === row.revision &&
    expiresAt &&
    Date.parse(expiresAt) <= briefDeadline(snapshot.event) &&
    Date.parse(expiresAt) > Date.now()
  ) {
    const parsed = briefForSources(refs.data).safeParse(row.brief);
    if (parsed.success && (await meetingEvidenceCurrent(tx, ctx.core, owner.userId, references(refs.data)))) {
      // Access to calendar metadata does not imply access to language models.
      try {
        await currentPrincipal(ctx, tx, owner);
        return { state: "available", document: parsed.data, sources: refs.data, expiresAt };
      } catch {
        return { state: "unavailable" };
      }
    }
  }
  await tx.update(occurrences).set(cleared).where(eq(occurrences.id, row.id));
  return { state: "unavailable" };
}
export async function occurrenceDetail(ctx: MeetingInference, owner: Owner, id: string, noticeId?: string) {
  const snapshot = await refreshEvent(ctx.core, owner, id);
  if (snapshot.row.cancelled && noticeId) throw notFound();
  if (snapshot.row.cancelled) return presentOccurrence(snapshot, { state: "unavailable" });
  return ctx.core.db.withTenant(owner, async (tx) => {
    const checked = await lockCurrentEvent(ctx.core, tx, owner, snapshot);
    if (noticeId && !(await reminderMatches(tx, owner, noticeId, checked))) throw notFound();
    return presentOccurrence(checked, await briefOf(ctx, owner, tx, checked));
  });
}

type Manual = { input: GenerateBrief; signal?: AbortSignal };
type Scheduled = { fence: MeetingFence; now: () => Date };
function claimed(tx: Tx, row: CurrentEvent["row"]) {
  return tx
    .select({ id: claims.id })
    .from(claims)
    .where(
      and(
        eq(claims.occurrenceId, row.id),
        eq(claims.operation, "prepare"),
        eq(claims.revision, row.revision),
      ),
    )
    .limit(1);
}
export async function prepareBrief(
  ctx: MeetingInference,
  owner: Owner,
  id: string,
  request: Manual | Scheduled,
) {
  const { core, memory, gateway } = ctx;
  const manual = "input" in request ? request.input : undefined;
  const schedule = "fence" in request ? request : undefined;
  const now = schedule?.now ?? (() => new Date());
  const signal = "signal" in request ? request.signal : undefined;
  const snapshot = await refreshEvent(core, owner, id, schedule?.fence, signal);
  const { row } = snapshot;
  if (row.cancelled) throw notFound();
  if (manual && row.revision !== manual.revision) throw changed();
  if (
    schedule &&
    (!isDue(snapshot, now()) ||
      (await core.db.withTenant(owner, async (tx) => (await claimed(tx, row)).length !== 0)))
  )
    throw changed();
  if (briefDeadline(snapshot.event) <= now().getTime()) throw changed();
  const q = snapshot.event.title;
  const embedding = await prepareEmbedding(createEmbeddingsClient(core.env), q).catch(() => null);
  const evidence = await core.db.withTenant(owner, async (tx) => {
    await currentPrincipal(ctx, tx, owner);
    await lockCurrentEvent(core, tx, owner, snapshot);
    return meetingEvidence(tx, core, {
      userId: owner.userId,
      memory,
      q,
      conversationIds: manual?.conversationIds ?? [],
      embedding,
    });
  });
  const { ranges, sources } = passages(snapshot, evidence);
  evidence.length = 0;
  const authorize = async (tx: Tx) => {
    const current = await lockCurrentEvent(core, tx, owner, snapshot);
    if (briefDeadline(current.event) <= now().getTime() || (schedule && !isDue(current, now())))
      throw changed();
    if (!(await meetingEvidenceCurrent(tx, core, owner.userId, references(sources)))) throw notFound();
    return current;
  };
  const call = await core.db.withTenant(owner, async (tx) => {
    const current = await authorize(tx);
    const model = manual?.model ?? (await gateway.listModels(tx, owner.userId)).defaultRef;
    if (!model) throw conflict("No model is available for this brief.", "meeting_model_unavailable");
    if (schedule) {
      const [claim] = await tx
        .insert(claims)
        .values({
          organizationId: owner.organizationId,
          ownerUserId: owner.userId,
          occurrenceId: id,
          operation: "prepare",
          revision: row.revision,
          dueAt: current.row.prepareAt!,
        })
        .onConflictDoNothing()
        .returning({ id: claims.id });
      if (!claim) throw changed();
    }
    return claimMeetingCall(ctx, tx, {
      owner,
      purpose: "meeting_brief",
      grantId: id,
      model,
      ranges,
      requestId: manual?.requestId ?? randomUUID(),
      authorize: async (tx) => {
        await authorize(tx);
        if (schedule) {
          const live = (await gateway.listModels(tx, owner.userId)).defaultRef;
          if (!live || modelRefKey(live) !== modelRefKey(model)) throw changed();
        }
      },
    });
  });
  try {
    const timeout = schedule
      ? AbortSignal.timeout(Math.max(1, Math.min(60000, Date.parse(row.startsAt!) - now().getTime())))
      : signal;
    const text = await runMeetingCall(call, ranges, timeout);
    ranges.length = 0;
    const document = output(text, sources);
    timeout?.throwIfAborted();
    const live = await refreshEvent(core, owner, id, schedule?.fence, timeout);
    if (live.row.revision !== row.revision || live.row.cancelled) throw changed();
    return await core.db.withTenant(owner, async (tx) => {
      await currentPrincipal(ctx, tx, owner);
      const current = await authorize(tx);
      const expiresAt = new Date(briefDeadline(current.event)).toISOString();
      if (now().getTime() >= Date.parse(expiresAt)) throw changed();
      timeout?.throwIfAborted();
      await tx
        .update(occurrences)
        .set({ brief: document, references: sources, briefUntil: expiresAt })
        .where(eq(occurrences.id, id));
      await core.audit.record(tx, {
        action: "meeting.brief_prepared",
        resourceType: "meeting_occurrence",
        resourceId: id,
      });
      return presentOccurrence(current, { state: "available", document, sources, expiresAt });
    });
  } catch (error) {
    await abandonMeetingCall(core, call);
    if (error instanceof HttpError) throw error;
    throw new HttpError(503, "meeting_generation_failed", "The brief is unavailable. You can try again.");
  } finally {
    ranges.length = 0;
  }
}
