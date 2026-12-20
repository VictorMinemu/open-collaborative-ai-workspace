import type {
  SessionEvent,
  WorkAssistantPrefix,
  WorkSessionDetail,
  WorkSessionEventRecord,
} from "@ocw/contracts";

/** Extra pages stay local to the viewer's detail read. Each wire page keeps its own size limit. */
export type TranscriptRead = WorkSessionDetail & {
  earlierPrefixes?: WorkAssistantPrefix[];
  /** A local permission invalidation. This is not a replacement read at the cached cursor. */
  rightsPending?: true;
};

type Prefix = Pick<WorkAssistantPrefix, "text" | "end" | "at" | "firstSeq" | "lastSeq" | "interrupted">;

export interface LiveAnswers {
  /** Materialized open rows for the timeline. Only the part past confirmed.end is provisional. */
  streaming: Record<string, string>;
  confirmed?: ReadonlyMap<string, Prefix>;
  streamedBytes?: ReadonlyMap<string, number>;
  sealed?: ReadonlySet<string>;
  /** A single replacement read is needed, starting from the last trustworthy stream cut. */
  refreshFrom?: number;
}

// One reducer belongs to one session. Escape legacy keys so no message ID can alias a scoped answer.
export function answerKey({ attemptId, messageId }: { attemptId?: string; messageId: string }) {
  if (attemptId) return `@${attemptId}:${messageId}`;
  return messageId.startsWith("@") ? `@${messageId}` : messageId;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Compare byte ranges, including a partial overlap inside a multibyte character.
 * Normal appends need neither re-encoding the existing answer nor slicing UTF-16. */
function extend(text: string, through: number, part: Pick<WorkAssistantPrefix, "start" | "end" | "text">) {
  if (part.start > through) return null;
  if (part.start === through) return text + part.text;
  const prior = encoder.encode(text);
  const bytes = encoder.encode(part.text);
  const overlap = Math.min(through - part.start, bytes.length);
  for (let i = 0; i < overlap; i++) if (prior[i + part.start] !== bytes[i]) return null;
  return part.end <= through ? text : text + decoder.decode(bytes.subarray(overlap));
}

export function committedOnly(state: LiveAnswers): LiveAnswers {
  const streaming: Record<string, string> = {};
  for (const [key, row] of state.confirmed ?? []) {
    if (!row.interrupted) streaming[key] = row.text;
  }
  return { ...state, streaming, streamedBytes: undefined };
}

export function repairAnswers(state: LiveAnswers, lastSeq: number) {
  return { ...committedOnly(state), refreshFrom: lastSeq };
}

type Range = Pick<WorkAssistantPrefix, "messageId" | "attemptId" | "start" | "end" | "text">;
type Position = Pick<Prefix, "at" | "firstSeq" | "lastSeq" | "interrupted">;

function addRange(state: LiveAnswers, part: Range, cut: number, position?: Position): LiveAnswers {
  const key = answerKey(part);
  const prefix = state.confirmed?.get(key);
  if (state.sealed?.has(key) || prefix?.interrupted || state.refreshFrom !== undefined) return state;
  const committed = prefix?.end ?? 0;
  const through = state.streamedBytes?.get(key) ?? committed;
  const visible = state.streaming[key] ?? "";
  // A provisional byte cannot bridge a hole in the committed prefix.
  if (position && part.start > committed) return repairAnswers(state, cut);
  const text = extend(visible, through, part);
  if (text === null) return repairAnswers(state, cut);
  if (part.end <= (position ? committed : through)) return state;

  const streaming = { ...state.streaming, [key]: text };
  const streamedBytes = new Map(state.streamedBytes);
  if (!position) {
    streamedBytes.set(key, part.end);
    return { ...state, streaming, streamedBytes };
  }
  const confirmed = new Map(state.confirmed);
  const saved = part.end >= through ? text : extend(prefix?.text ?? "", committed, part);
  if (saved === null) return repairAnswers(state, cut);
  confirmed.set(key, {
    ...position,
    firstSeq: prefix?.firstSeq ?? position.firstSeq,
    at: prefix?.at ?? position.at,
    text: saved,
    end: part.end,
  });
  if (position.interrupted) delete streaming[key];
  if (part.end >= through || position.interrupted) streamedBytes.delete(key);
  return { ...state, confirmed, streaming, streamedBytes };
}

export function assistantDelta(
  state: LiveAnswers,
  event: Extract<SessionEvent, { type: "assistant.delta" }>,
  cut: number,
): LiveAnswers {
  const key = answerKey(event);
  if (!event.messageId || state.sealed?.has(key) || state.refreshFrom !== undefined) return state;
  if (event.attemptId && event.start !== undefined && event.end !== undefined)
    return addRange(state, { ...event, attemptId: event.attemptId, start: event.start, end: event.end }, cut);
  // A pre-negotiation peer has no offsets. Its full message is still authoritative.
  const before = Object.hasOwn(state.streaming, key) ? state.streaming[key] : "";
  return { ...state, streaming: { ...state.streaming, [key]: (before ?? "") + event.text } };
}

export function endsTurn(event: SessionEvent) {
  return (
    (event.type === "prompt.completed" && !event.steerEnded) ||
    (event.type === "session.state" && ["idle", "completed", "failed", "archived"].includes(event.status))
  );
}

export function assistantRecord(
  state: LiveAnswers,
  { seq, at, event }: WorkSessionEventRecord,
  cut: number,
): LiveAnswers {
  if (event.type === "assistant.checkpoint")
    return addRange(state, event, cut, { at, firstSeq: seq, lastSeq: seq, interrupted: false });
  if (event.type === "assistant.message") {
    const key = answerKey(event);
    if (state.sealed?.has(key)) return state;
    const confirmed = new Map(state.confirmed);
    const streamedBytes = new Map(state.streamedBytes);
    const streaming = { ...state.streaming };
    delete streaming[key];
    confirmed.delete(key);
    streamedBytes.delete(key);
    return { ...state, confirmed, streamedBytes, streaming, sealed: new Set(state.sealed).add(key) };
  }
  if (!endsTurn(event)) return state;
  const confirmed = new Map(state.confirmed);
  const streaming = { ...state.streaming };
  for (const key of Object.keys(streaming)) {
    const row = confirmed.get(key);
    if (row && row.lastSeq >= seq) continue;
    if (row) confirmed.set(key, { ...row, interrupted: true });
    delete streaming[key];
  }
  return { ...state, confirmed, streaming, streamedBytes: undefined };
}

/** The newest event window can start halfway through a message. Rebuild the older
 * ranges first. A final already present in the cut supersedes all of its checkpoints. */
export function replayAnswers(
  detail: TranscriptRead,
  events: WorkSessionEventRecord[],
  previousFinals?: ReadonlySet<string>,
): LiveAnswers {
  const sealed = new Set(previousFinals);
  for (const { event } of events) if (event.type === "assistant.message") sealed.add(answerKey(event));
  let state: LiveAnswers = { streaming: {}, sealed };
  const items = [...(detail.earlierPrefixes ?? []), ...(detail.assistantPrefixes?.items ?? [])];
  const highWater = new Map<string, number>();
  for (const part of items) {
    const key = answerKey(part);
    if (sealed.has(key)) continue;
    const high = highWater.get(key);
    if (part.lastSeq > detail.lastSeq || (high !== undefined && high !== part.highWater))
      return repairAnswers(state, detail.lastSeq);
    highWater.set(key, part.highWater);
    state = addRange(state, part, detail.lastSeq, {
      ...part,
      interrupted: part.interrupted && part.end === part.highWater,
    });
  }
  for (const [key, bytes] of highWater)
    if (state.confirmed?.get(key)?.end !== bytes) return repairAnswers(state, detail.lastSeq);
  for (const row of events) state = assistantRecord(state, row, detail.lastSeq);
  return state;
}
