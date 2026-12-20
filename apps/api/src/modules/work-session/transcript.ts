import {
  CHECKPOINT_PAGE_SIZE,
  EventTypes,
  WorkApproval,
  type WorkAssistantPrefix,
  type WorkAssistantPrefixes,
  WorkPrompt,
  WorkSession,
  WorkSessionCommentEvent,
  WorkSessionEventPayload,
  type WorkSessionEventRecord,
  WorkSessionVisibilityChangedEvent,
  type WorkTranscriptItem,
} from "@ocw/contracts";
import { streamEvents, type Tx, tenantOf, workSessions } from "@ocw/db";
import { and, desc, eq, lte, sql } from "drizzle-orm";
import { sha256Hex } from "../../lib/crypto";
import { badRequest } from "../../lib/errors";
import { type PermissionService, uuidArray } from "../organization";
import { sessionFacts } from "./facts";
import { normalizeEvent, sharedPrompt, sharedSessionEvent, wsTopic } from "./service";
import { withoutViewerFields } from "./viewer-fields";

const EVENT_WINDOW = 1500;

/** A cursor is only a position. The route authorizes the caller again on each page. */
function cursor(id: string, cut: number, before: number) {
  return Buffer.from(`${id}:${cut}:${before}`).toString("base64url");
}

function position(id: string, head: number, value?: string) {
  if (value === undefined) return { lastSeq: head, before: null };
  const [, cut, older] = Buffer.from(value, "base64url").toString("utf8").split(":");
  const lastSeq = Number(cut);
  const before = Number(older);
  if (
    !Number.isSafeInteger(lastSeq) ||
    lastSeq > head ||
    !Number.isSafeInteger(before) ||
    before <= 1 ||
    before > lastSeq ||
    value !== cursor(id, lastSeq, before)
  )
    throw badRequest("Invalid checkpoint cursor.");
  return { lastSeq, before };
}

/** Re-read both the row and its audience on either side of a historical read.
 * A cursor is never a substitute for a current member of this tenant. */
export async function mayReadTranscript(
  tx: Tx,
  perms: PermissionService,
  id: string,
  userId: string | null | undefined,
) {
  if (!userId || userId !== tenantOf(tx).userId) return false;
  const [session] = await tx
    .select({ id: workSessions.id, deviceId: workSessions.deviceId, createdBy: workSessions.createdBy })
    .from(workSessions)
    .where(and(eq(workSessions.id, id), eq(workSessions.organizationId, tenantOf(tx).organizationId)));
  if (!session) return false;
  return (
    await perms.decide(
      tx,
      { kind: "user", userId },
      "work_session.read",
      await sessionFacts(tx, userId, session),
    )
  ).allowed;
}

/** Reject invalid historical envelopes. Never treat a legacy field as a new source
 * of terminal evidence. Assistant reasoning remains eligible only for human timelines. */
function timelinePayload(payload: unknown) {
  // Reject historical material from an unsupported mixed client before schema
  // parsing can strip its discriminator and expose a text-only interpretation.
  if (payload && typeof payload === "object") {
    const marked = (value: unknown) =>
      !!value && typeof value === "object" && ("hostFileRefs" in value || "promptFileRefs" in value);
    if (marked(payload) || ("event" in payload && marked(payload.event))) return null;
  }
  const parsed = WorkSessionEventPayload.safeParse(payload);
  if (!parsed.success) return null;
  const { at, event } = parsed.data;
  if (event.type === "assistant.delta") return null;
  return { at, event: sharedSessionEvent(normalizeEvent(event)) };
}

export function transcriptEvent(seq: number, payload: unknown): WorkSessionEventRecord | null {
  const visible = timelinePayload(payload);
  return visible ? { seq, ...visible } : null;
}

/** An invalid or unknown row retains its sequence number with an empty payload.
 * Attachments, decisions and private checkout state require a fresh detail request. */
export function replayPayload(type: string, payload: unknown) {
  switch (type) {
    case EventTypes.sessionComment:
      return WorkSessionCommentEvent.safeParse(payload).data ?? {};
    case EventTypes.workSessionEvent:
      return timelinePayload(payload) ?? {};
    case EventTypes.promptUpdated:
      return sharedPrompt(payload);
    case EventTypes.workSessionChanges:
      return { invalidated: true };
    case EventTypes.workSessionVisibilityChanged:
      return WorkSessionVisibilityChangedEvent.safeParse(payload).data ?? {};
    case EventTypes.workSessionUpdated: {
      const session = WorkSession.safeParse(payload);
      return session.success ? withoutViewerFields(session.data) : {};
    }
    case EventTypes.approvalUpdated: {
      const approval = WorkApproval.safeParse(payload);
      if (!approval.success) return {};
      return {
        ...approval.data,
        canDecide: false,
        comment: null,
        decidedByName: null,
        request: { tool: "a tool", summary: "Waiting for an authorized participant.", paths: [] },
      };
    }
    default:
      return {};
  }
}

/** Page over checkpoint rows, not messages. A single long answer must never
 * cause an unbounded JSON aggregate. Rank only keys, offsets and turn boundaries,
 * then fetch the bodies of the selected ranges. Finals and turn endings are
 * evaluated against the entire cut even when loading an earlier page. */
async function assistantPrefixes(
  tx: Tx,
  id: string,
  lastSeq: number,
  before: number | null,
): Promise<WorkAssistantPrefixes> {
  const topic = wsTopic(id);
  const { organizationId } = tenantOf(tx);
  const { rows } = await tx.execute<{
    seq: string;
    payload: unknown;
    high_water: string;
    interrupted: boolean;
  }>(sql`
    with source as (
      select seq, payload->'event'->>'type' as kind,
        payload->'event'->>'attemptId' as attempt, payload->'event'->>'messageId' as message,
        case when payload->'event'->>'type' = 'assistant.checkpoint'
          then (payload->'event'->>'end')::bigint end as byte_end,
        case
          when payload->'event'->>'type' = 'prompt.completed'
            and (payload->'event'->>'steerEnded') is distinct from 'true' then seq
          when payload->'event'->>'type' = 'session.state'
            and payload->'event'->>'status' in ('idle','completed','failed','archived') then seq
        end as boundary
      from app.stream_events
      where organization_id=${organizationId} and stream_id=${topic} and seq<=${lastSeq}
        and type=${EventTypes.workSessionEvent}
        and payload->'event'->>'type' in ('assistant.checkpoint','assistant.message','prompt.completed','session.state')
    ), ranked as (
      select seq,kind, max(byte_end) over answer as high_water,
        bool_or(kind='assistant.message') over answer as finalized,
        coalesce(max(boundary) over () > max(seq) over answer, false) as interrupted
      from source window answer as (partition by attempt,message)
    ), page as (
      select seq, high_water, interrupted from ranked
      where kind='assistant.checkpoint' and not finalized
        ${before === null ? sql`` : sql`and seq<${before}`}
      order by seq desc limit ${CHECKPOINT_PAGE_SIZE + 1}
    )
    select p.seq,p.high_water,p.interrupted,e.payload
    from page p join app.stream_events e on e.seq=p.seq and e.stream_id=${topic} and e.organization_id=${organizationId}
    order by p.seq desc
  `);
  const ranges = new Map<string, WorkAssistantPrefix>();
  const page = rows.slice(0, CHECKPOINT_PAGE_SIZE).reverse();
  for (const row of page) {
    const seq = Number(row.seq);
    const record = transcriptEvent(seq, row.payload);
    if (record?.event.type !== "assistant.checkpoint") throw new Error("Invalid committed checkpoint");
    const { attemptId, messageId, start, end, text } = record.event;
    const key = `${attemptId}:${messageId}`;
    const range = ranges.get(key);
    if (range) {
      if (range.end !== start) throw new Error("Noncontiguous committed checkpoints");
      range.text += text;
      range.end = end;
      range.lastSeq = seq;
    } else {
      ranges.set(key, {
        attemptId,
        messageId,
        at: record.at,
        firstSeq: seq,
        lastSeq: seq,
        start,
        end,
        text,
        highWater: Number(row.high_water),
        incomplete: true,
        interrupted: row.interrupted,
      });
    }
  }
  return {
    items: [...ranges.values()],
    nextCursor: rows.length > CHECKPOINT_PAGE_SIZE ? cursor(id, lastSeq, Number(page[0]!.seq)) : null,
  };
}

export async function transcriptSnapshot(tx: Tx, id: string, head: number, checkpointCursor?: string) {
  const { lastSeq, before } = position(id, head, checkpointCursor);
  const rows = await tx
    .select({ seq: streamEvents.seq, payload: streamEvents.payload })
    .from(streamEvents)
    .where(
      and(
        eq(streamEvents.organizationId, tenantOf(tx).organizationId),
        eq(streamEvents.streamId, wsTopic(id)),
        eq(streamEvents.type, EventTypes.workSessionEvent),
        lte(streamEvents.seq, lastSeq),
      ),
    )
    .orderBy(desc(streamEvents.seq))
    .limit(EVENT_WINDOW);
  const events = rows
    .reverse()
    .map((r) => transcriptEvent(r.seq, r.payload))
    .filter((e) => e !== null);
  return { events, lastSeq, assistantPrefixes: await assistantPrefixes(tx, id, lastSeq, before) };
}

/** Select positions by stream sequence, never by event time. The same committed
 * cut backs keyword search and the transcript. Rank just identifiers, leaving the
 * large payloads in PostgreSQL until a row has survived canonicalization. */
export function canonicalHistory(tx: Tx, ids: string[], cut: string | number) {
  const { organizationId } = tenantOf(tx);
  const search = typeof cut === "string";
  const bound = search ? sql`created_at<=${cut}::timestamptz` : sql`seq<=${cut}`;
  return sql`
    with sessions as (
      select s.id, s.title, 'ws:'||s.id as topic, h.seq as head
      from unnest(${uuidArray(ids)}) allowed(id)
      join app.work_sessions s on s.id=allowed.id and s.organization_id=${organizationId}
      cross join lateral (select seq from app.stream_events
        where stream_id='ws:'||s.id and organization_id=${organizationId} and ${bound}
        order by seq desc limit 1) h
    ), prompts as materialized (
      select p.work_session_id, p.id::text as prompt, p.body, p.version
      from app.work_prompts p join sessions s on s.id=p.work_session_id
      where p.organization_id=${organizationId} and p.status<>'cancelled'
    ), source as (
      select s.id, s.head, e.seq, e.type, e.created_at, e.payload,
        e.payload->'event'->>'type' as kind, e.payload->'event'->>'messageId' as message,
        e.payload->'event'->>'attemptId' as attempt,
        max(e.seq) filter (where e.type=${EventTypes.workSessionEvent} and e.payload->'event'->>'type'='prompt.started')
          over (partition by s.id order by e.seq) as turn,
        case when e.type=${EventTypes.promptUpdated} then e.payload->>'id' end as prompt,
        case when e.type=${EventTypes.promptUpdated} then e.payload->>'version' end as version,
        e.type=${EventTypes.workSessionUpdated} and e.payload->>'title'=s.title as current_title
      from sessions s cross join lateral (
        select seq, type, created_at, payload from app.stream_events
        where stream_id=s.topic and organization_id=${organizationId} and seq<=s.head
        offset 0
      ) e
      where e.type in (${EventTypes.workSessionUpdated},${EventTypes.promptUpdated})
        or (e.type=${EventTypes.workSessionEvent} and ${
          search
            ? sql`e.payload->'event'->>'type' in ('prompt.started','assistant.message')`
            : sql`e.payload->'event'->>'type'<>'assistant.delta'`
        })
        ${search ? sql`` : sql`or e.type=${EventTypes.sessionComment}`}
    ), ranked as (
      select e.*,
        max(seq) filter (where current_title) over (partition by id) as title_seq,
        min(seq) over (partition by id, prompt, version) as prompt_seq,
        max(seq) filter (where kind='assistant.message')
          over (partition by id, coalesce(attempt,turn::text),message) as final_seq
      from source e
    ), records as (
      select e.id, e.head, e.seq, e.type, e.version, e.created_at, e.payload,
        case when e.current_title then e.payload->>'title'
             when e.type=${EventTypes.promptUpdated} then p.body
             when e.kind='assistant.message' then e.payload->'event'->>'text' end as body
      from ranked e left join prompts p on p.work_session_id=e.id and p.prompt=e.prompt
      where e.seq=e.title_seq
        or (e.seq=e.prompt_seq and p.body=e.payload->>'body'
          and p.version::text=coalesce(e.version, '1'))
        or (e.type=${EventTypes.workSessionEvent} and e.kind='assistant.message' and e.seq=e.final_seq)
        ${
          search
            ? sql``
            : sql`or e.type=${EventTypes.sessionComment}
          or (e.type=${EventTypes.workSessionEvent} and e.kind<>'assistant.message'
            and (e.kind<>'assistant.checkpoint' or e.final_seq is null))`
        }
    )`;
}

export function historyRevision(row: { type: string; version: string | null; fingerprint: string | null }) {
  return sha256Hex(JSON.stringify([row.type, row.version, row.fingerprint]));
}

export type HistoryRecord = {
  seq: string;
  type: string;
  version: string | null;
  fingerprint: string | null;
  created_at: Date;
  payload: unknown;
};

/** Carry only the fields used to draw the historical row. No grants, private
 * attachment handles, origin metadata or comment operation keys travel with it. */
export function historyItem(id: string, row: HistoryRecord): WorkTranscriptItem | null {
  const seq = Number(row.seq);
  const at = new Date(row.created_at).toISOString();
  if (row.type === EventTypes.workSessionEvent) {
    const event = transcriptEvent(seq, row.payload);
    return event ? { kind: "event", ...event } : null;
  }
  if (row.type === EventTypes.promptUpdated) {
    const prompt = WorkPrompt.safeParse(sharedPrompt(row.payload)).data;
    if (!prompt || prompt.workSessionId !== id) return null;
    return {
      kind: "prompt",
      seq,
      at,
      id: prompt.id,
      authorUserId: prompt.authorUserId,
      authorName: prompt.authorName,
      body: prompt.body,
    };
  }
  if (row.type === EventTypes.sessionComment) {
    const comment = WorkSessionCommentEvent.safeParse(row.payload).data;
    if (!comment || comment.sessionId !== id) return null;
    return { kind: "comment", seq, at: comment.at, userId: comment.userId, text: comment.text };
  }
  const session = WorkSession.safeParse(row.payload).data;
  return session?.id === id ? { kind: "title", seq, at, text: session.title } : null;
}

export interface TranscriptPosition {
  sessionId: string;
  seq: number;
  lastSeq: number;
  revision: string;
  direction?: "before" | "after";
  boundary?: number;
}

/** A hit includes its target. Continuations are exclusive and keep the hit
 * bound, so withdrawing the matched prompt also retires later pages. */
export async function readHistoryPage(
  tx: Tx,
  id: string,
  lastSeq: number,
  limit: number,
  position?: TranscriptPosition,
) {
  const forward = position?.direction === "after";
  const boundary = position?.boundary ?? position?.seq;
  const order = forward ? sql`asc` : sql`desc`;
  const items: WorkTranscriptItem[] = [];
  let bytes = 0;
  let more = false;
  let newer = false;
  let last: number | undefined;
  let revision: string | undefined;
  // Project a bounded page at a time. Invalid legacy rows advance only the internal
  // scan, so they cannot hide the next valid record or create a continuation.
  while (!more) {
    const edge: number | undefined = last ?? boundary;
    const condition =
      edge === undefined
        ? sql`true`
        : forward
          ? sql`seq>${edge}`
          : last || position?.direction
            ? sql`seq<${edge}`
            : sql`seq<=${edge}`;
    const take = limit + 1 - items.length;
    const { rows } = await tx.execute<HistoryRecord & { selected: boolean; newer: boolean }>(sql`
      ${canonicalHistory(tx, [id], lastSeq)}, page as (
        select seq from records where ${condition} order by seq ${order} limit ${take}
      )
      select r.seq,r.type,r.version,r.payload,r.created_at,
        encode(sha256(convert_to(r.body,'UTF8')), 'hex') as fingerprint,
        p.seq is not null as selected,
        exists(select from records where seq>${boundary ?? lastSeq}) as newer
      from records r left join page p using (seq)
      where p.seq is not null or r.seq in (${position?.seq ?? 0},${boundary ?? 0})
      order by r.seq ${order}`);
    if (
      position &&
      (!rows.some(
        (r) =>
          Number(r.seq) === position.seq && historyRevision(r) === position.revision && historyItem(id, r),
      ) ||
        !rows.some((r) => Number(r.seq) === boundary && historyItem(id, r)))
    )
      throw badRequest("Invalid history position.");
    newer = !!rows[0]?.newer;
    const selected = rows.filter((r) => r.selected);
    for (const row of selected) {
      const item = historyItem(id, row);
      if (!item) continue;
      // Leave space for the two cursors in the packaged client's bounded reply.
      bytes += Buffer.byteLength(JSON.stringify(item));
      if (items.length === limit || bytes > 2 * 1024 * 1024 - 4096) {
        more = true;
        break;
      }
      items.push(item);
      revision = historyRevision(row);
    }
    if (selected.length < take) break;
    last = Number(selected.at(-1)!.seq);
  }
  if (!forward) items.reverse();
  const edge = (seq: number | undefined, direction: "before" | "after") => {
    if (!seq || !revision) return null;
    return {
      sessionId: id,
      lastSeq,
      seq: position?.seq ?? seq,
      revision: position?.revision ?? revision,
      direction,
      boundary: seq,
    };
  };
  return {
    sessionId: id,
    lastSeq,
    items,
    matchSeq: position && !position.direction ? position.seq : null,
    before: forward || more ? edge(items[0]?.seq, "before") : null,
    after: (forward ? more : newer || position?.direction === "before")
      ? edge(items.at(-1)?.seq, "after")
      : null,
  };
}
