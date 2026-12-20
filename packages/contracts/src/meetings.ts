import { z } from "zod";
import { ConversationKind } from "./chat";
import { Id, IsoDateTime } from "./common";

const safeLabel = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((s) => !/[\p{Cc}\p{Cf}]/u.test(s));
export const MeetingSourceId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._@+-]{0,255}$/u);
export const MeetingVersion = z.string().regex(/^[a-f0-9]{64}$/u);
export const MeetingSource = z.strictObject({
  serverId: Id,
  account: z.string().refine((s) => s.startsWith("account:") && Id.safeParse(s.slice(8)).success),
  version: MeetingVersion,
});
export type MeetingSource = z.infer<typeof MeetingSource>;
export const MeetingAccount = MeetingSource.extend({
  serverName: safeLabel(128),
  label: safeLabel(60),
  recordings: z.boolean(),
  calendar: z.boolean(),
  status: z.enum(["connected", "needs_reconnect", "unsupported", "approval_required"]),
});
export type MeetingAccount = z.infer<typeof MeetingAccount>;
export const MeetingAccounts = z.strictObject({ accounts: z.array(MeetingAccount).max(256) });
export const MeetingCursor = z.string().regex(/^[A-Za-z0-9_-]{1,4096}$/u);
export const RecordingChoice = MeetingSource.extend({ cursor: MeetingCursor.optional() });
export const RecordingSelection = MeetingSource.extend({ id: MeetingSourceId, revision: MeetingSourceId });
export type RecordingSelection = z.infer<typeof RecordingSelection>;
export const RecordingAvailability = z.enum([
  "ready",
  "not_transcribed",
  "processing",
  "partial",
  "empty",
  "too_large",
  "unreadable",
]);
export const MeetingRecording = z.strictObject({
  id: MeetingSourceId,
  revision: MeetingSourceId,
  title: safeLabel(256),
  recordedAt: IsoDateTime,
  status: RecordingAvailability,
});
export type MeetingRecording = z.infer<typeof MeetingRecording>;
function distinct<T extends { id: string }>(items: T[]) {
  return new Set(items.map((x) => x.id)).size === items.length;
}
export const MeetingRecordingPage = z.strictObject({
  items: z.array(MeetingRecording).max(50).refine(distinct),
  next: MeetingCursor.nullable(),
});
export type MeetingRecordingPage = z.infer<typeof MeetingRecordingPage>;

export const MeetingCalendarChoice = MeetingSource.extend({
  calendarId: MeetingSourceId,
  cursor: MeetingCursor.optional(),
});
export type MeetingCalendarChoice = z.infer<typeof MeetingCalendarChoice>;
const eventFields = {
  id: MeetingSourceId,
  revision: MeetingSourceId,
  calendarId: MeetingSourceId,
  title: safeLabel(256),
  cancelled: z.boolean(),
  organizer: safeLabel(256).optional(),
  attendees: z.array(safeLabel(256)).max(100).optional(),
};
const validZone = safeLabel(90).refine((zone) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
});
export const MeetingCalendarEvent = z.union([
  z
    .strictObject({
      ...eventFields,
      startsAt: IsoDateTime,
      originalStart: IsoDateTime,
      zone: validZone,
      endsAt: IsoDateTime.optional(),
    })
    .refine((row) => !row.endsAt || Date.parse(row.endsAt) > Date.parse(row.startsAt)),
  z.strictObject({ ...eventFields, date: z.iso.date() }),
]);
export type MeetingCalendarEvent = z.infer<typeof MeetingCalendarEvent>;
export const MeetingCalendarPage = z.strictObject({
  items: z.array(MeetingCalendarEvent).max(50).refine(distinct),
  next: MeetingCursor.nullable(),
});
export type MeetingCalendarPage = z.infer<typeof MeetingCalendarPage>;

export const MeetingRange = z
  .strictObject({
    id: z.string().regex(/^r[1-9][0-9]{0,3}$/u),
    startMs: z.number().int().min(0).max(7200000),
    endMs: z.number().int().positive().max(7200000),
    text: z.string().trim().min(1).max(65536),
  })
  .refine((r) => r.endMs > r.startMs);
export type MeetingRange = z.infer<typeof MeetingRange>;
export const MeetingRanges = z
  .array(MeetingRange)
  .min(1)
  .max(500)
  .refine(
    (ranges) =>
      ranges.every((r, i) => r.id === `r${i + 1}` && (!i || r.startMs >= ranges[i - 1]!.endMs)) &&
      new TextEncoder().encode(ranges.map((x) => x.text).join("\n")).length <= 262144,
  );
export const MeetingUnavailable = z.enum([
  "not_connected",
  "needs_reconnect",
  "approval_required",
  "unreadable",
  "not_transcribed",
  "processing",
  "partial",
  "empty",
  "too_large",
  "changed",
  "cursor_invalid",
  "unsupported",
  "unavailable",
]);
export type MeetingUnavailable = z.infer<typeof MeetingUnavailable>;

import { ModelRef } from "./ai-generation";
import { DictationEngine } from "./dictation";

export const MEETING_AUDIO = {
  rate: 16000,
  partFrames: 4800000,
  frames: 115200000,
  parts: 24,
  header: 44,
  workingBytes: 64 * 1024 * 1024,
} as const;
const frameCount = z.number().int().positive().max(MEETING_AUDIO.frames);
const partIndex = z
  .int()
  .min(0)
  .max(MEETING_AUDIO.parts - 1);
const fragmentText = z
  .string()
  .trim()
  .min(1)
  .max(65536)
  .refine((s) => new TextEncoder().encode(s).byteLength <= 65536);
export const AudioIntakeRequest = z.strictObject({
  engine: DictationEngine,
  totalFrames: frameCount,
  confirm: z.literal(true),
});
export const AudioSegmentClaim = z.strictObject({
  id: Id,
  requestKey: Id,
  part: z
    .string()
    .regex(/^(?:0|[1-9]|1[0-9]|2[0-3])$/u)
    .transform(Number)
    .pipe(partIndex),
});
export const AudioSegmentOptions = z.strictObject({ replace: Id.optional() });
const segment = { requestKey: Id, part: partIndex, frames: frameCount.max(MEETING_AUDIO.partFrames) };
export const AudioSegmentAnswer = z.strictObject({ ...segment, text: fragmentText });
export type AudioSegmentAnswer = z.infer<typeof AudioSegmentAnswer>;
export const AudioIntake = z.strictObject({
  id: Id,
  engine: DictationEngine,
  totalFrames: frameCount,
  frames: z.int().min(0).max(MEETING_AUDIO.frames),
  expiresAt: IsoDateTime,
  segments: z
    .array(z.strictObject({ ...segment, state: z.enum(["accepted", "processing", "failed", "uncertain"]) }))
    .max(24),
});
export type AudioIntake = z.infer<typeof AudioIntake>;
export const AudioSubmission = z.strictObject({
  id: Id,
  fragments: z
    .array(z.strictObject({ requestKey: Id, text: fragmentText }))
    .min(1)
    .max(24)
    .refine(
      (items) =>
        new Set(items.map((item) => item.requestKey)).size === items.length &&
        new TextEncoder().encode(items.map((item) => item.text).join("\n")).byteLength <= 262144,
    ),
});
export type AudioSubmission = z.infer<typeof AudioSubmission>;

const citation = z.string().regex(/^r[1-9][0-9]{0,2}$/u);
export const MeetingLine = z.strictObject({
  text: safeLabel(2048),
  citations: z
    .array(citation)
    .min(1)
    .max(20)
    .refine((items) => new Set(items).size === items.length),
});
export type MeetingLine = z.infer<typeof MeetingLine>;
const lines = z.array(MeetingLine).max(64);
export const MeetingTask = MeetingLine.extend({
  owner: safeLabel(128).nullable(),
  due: z.iso.date().nullable(),
});
const documentBytes = (doc: unknown) => new TextEncoder().encode(JSON.stringify(doc)).length <= 65536;
export const MeetingMinutes = z
  .strictObject({
    summary: lines.min(1),
    decisions: lines,
    tasks: z.array(MeetingTask).max(64),
    followUps: lines,
    uncertainties: lines,
  })
  .refine(documentBytes);
export type MeetingMinutes = z.infer<typeof MeetingMinutes>;
export function minutesForRanges(count: number) {
  return MeetingMinutes.refine(
    (document) =>
      Number.isSafeInteger(count) &&
      count >= 1 &&
      count <= 500 &&
      Object.values(document).every((section) =>
        section.every((line) => line.citations.every((c) => Number(c.slice(1)) <= count)),
      ),
  );
}
const generation = { requestId: Id, model: ModelRef.strict() };
export const GenerateMinutes = z.discriminatedUnion("source", [
  z.strictObject({ ...generation, source: z.literal("recording"), recording: RecordingSelection }),
  z.strictObject({ ...generation, source: z.literal("audio"), audio: AudioSubmission }),
]);
export type GenerateMinutes = z.infer<typeof GenerateMinutes>;
const reviewFields = {
  document: MeetingMinutes,
  rangeCount: z.int().min(1).max(500),
  expiresAt: IsoDateTime,
};
export const MeetingReview = z.strictObject({ ...reviewFields, proof: Id });
export type MeetingReview = z.infer<typeof MeetingReview>;
export const CheckMeetingReview = MeetingReview.pick({ proof: true });
export const MeetingReviewStatus = MeetingReview.pick({ expiresAt: true });
export const SaveMeetingDraft = z.strictObject({
  proof: Id,
  document: MeetingMinutes,
  confirm: z.literal(true),
});
export const EditMeetingDraft = z.strictObject({ revision: z.int().positive(), document: MeetingMinutes });
export const DeleteMeetingDraft = z.strictObject({
  revision: z
    .string()
    .regex(/^[1-9][0-9]{0,8}$/u)
    .transform(Number),
});
const draftFields = {
  id: Id,
  revision: z.int().positive(),
  updatedAt: IsoDateTime,
  source: z.enum(["audio", "recording"]),
};
export const MeetingDraft = MeetingReview.omit({ proof: true }).extend(draftFields);
export type MeetingDraft = z.infer<typeof MeetingDraft>;
export const MeetingDraftList = z.strictObject({
  items: z.array(z.strictObject({ ...draftFields, title: safeLabel(256), expiresAt: IsoDateTime })).max(50),
});

export const PublicationField = z.enum(["summary", "decisions", "tasks", "followUps", "uncertainties"]);
export type PublicationField = z.infer<typeof PublicationField>;
const publishedFields = z
  .array(PublicationField)
  .min(1)
  .max(5)
  .refine((items) => new Set(items).size === items.length);
export const PublicationChannel = z.strictObject({ id: Id, name: safeLabel(128) });
export const PublicationChannels = z.strictObject({ items: z.array(PublicationChannel).max(500) });
export const PreviewMinutes = z.strictObject({
  channelId: Id,
  revision: z.int().positive(),
  fields: publishedFields,
});
export const ConfirmMinutes = z.strictObject({ actionHash: MeetingVersion, fields: publishedFields });
export const PublicationPreview = ConfirmMinutes.extend({
  channel: PublicationChannel,
  body: z.string().min(1).max(20000),
  expiresAt: IsoDateTime,
  audience: z.strictObject({
    people: z.int().nonnegative(),
    agents: z.int().nonnegative(),
    visibility: z.enum(["public", "private"]),
  }),
});
export type PublicationPreview = z.infer<typeof PublicationPreview>;
export const PublishedMinutes = z.strictObject({ messageId: Id, channel: PublicationChannel });

export const CalendarEnrollment = z.strictObject({
  id: Id,
  sourceVersion: MeetingVersion,
  calendarId: MeetingSourceId,
  prepare: z.boolean(),
  remind: z.boolean(),
});
export type CalendarEnrollment = z.infer<typeof CalendarEnrollment>;
const onePreference = (value: { prepare?: boolean | null; remind?: boolean | null }) =>
  value.prepare !== undefined || value.remind !== undefined;
export const SetCalendarEnrollment = z
  .strictObject({
    sourceVersion: MeetingVersion,
    prepare: z.boolean().optional(),
    remind: z.boolean().optional(),
  })
  .refine(onePreference);
export type SetCalendarEnrollment = z.infer<typeof SetCalendarEnrollment>;
export const SetOccurrence = z
  .strictObject({
    revision: MeetingVersion,
    prepare: z.boolean().nullable().optional(),
    remind: z.boolean().nullable().optional(),
  })
  .refine(onePreference);
export type SetOccurrence = z.infer<typeof SetOccurrence>;
export const MeetingBriefDocument = z
  .strictObject({
    summary: lines.min(1).max(16),
    questions: lines.max(16),
    actions: lines.max(16),
    uncertainties: lines.max(16),
  })
  .refine(documentBytes);
export type MeetingBriefDocument = z.infer<typeof MeetingBriefDocument>;
export const BriefSource = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("event"), citation: z.literal("r1"), revision: MeetingVersion }),
  z.strictObject({
    kind: z.enum(["message", "card"]),
    citation,
    conversationId: Id,
    messageId: Id,
    conversationKind: ConversationKind,
    threadRootId: Id.nullable(),
    version: z.int().nonnegative(),
  }),
]);
export type BriefSource = z.infer<typeof BriefSource>;
export const BriefSources = z
  .array(BriefSource)
  .min(1)
  .max(9)
  .refine((sources) =>
    sources.every((ref, i) => ref.citation === "r" + (i + 1) && (ref.kind === "event") === (i === 0)),
  );
export function briefForSources(sources: BriefSource[]) {
  return MeetingBriefDocument.refine(
    (document) =>
      BriefSources.safeParse(sources).success &&
      Object.values(document).every((section) =>
        section.every((line) => line.citations.every((c) => sources.some((s) => s.citation === c))),
      ),
  );
}
const BriefView = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("empty") }),
  z.strictObject({ state: z.literal("unavailable") }),
  z.strictObject({
    state: z.literal("available"),
    document: MeetingBriefDocument,
    sources: BriefSources,
    expiresAt: IsoDateTime,
  }),
]);
export type BriefView = z.infer<typeof BriefView>;
export const GenerateBrief = z.strictObject({
  ...generation,
  revision: MeetingVersion,
  conversationIds: z
    .array(Id)
    .max(8)
    .refine((ids) => ids.length === new Set(ids).size)
    .optional(),
});
export type GenerateBrief = z.infer<typeof GenerateBrief>;
export const OccurrenceReference = z.strictObject({ notice: Id.optional() });
export const LiveOccurrence = z
  .strictObject({
    id: Id,
    calendar: CalendarEnrollment,
    revision: MeetingVersion,
    title: safeLabel(256),
    startsAt: IsoDateTime.nullable(),
    date: z.iso.date().nullable(),
    zone: validZone.nullable(),
    cancelled: z.boolean(),
    prepare: z.boolean().nullable(),
    remind: z.boolean().nullable(),
    effective: z.strictObject({ prepare: z.boolean(), remind: z.boolean() }),
    prepareAt: IsoDateTime.nullable(),
    notifyAt: IsoDateTime.nullable(),
    brief: BriefView,
  })
  .refine(
    (o) =>
      Boolean(o.startsAt) === Boolean(o.zone) &&
      Boolean(o.startsAt) !== Boolean(o.date) &&
      (!o.cancelled || (!o.prepareAt && !o.notifyAt && o.brief.state !== "available")) &&
      (o.startsAt !== null || (!o.notifyAt && !o.prepareAt)),
  );
export type LiveOccurrence = z.infer<typeof LiveOccurrence>;
export const CalendarMeetingList = z.strictObject({
  calendar: CalendarEnrollment,
  items: z.array(LiveOccurrence).max(50).refine(distinct),
  next: MeetingCursor.nullable(),
});
export type CalendarMeetingList = z.infer<typeof CalendarMeetingList>;
