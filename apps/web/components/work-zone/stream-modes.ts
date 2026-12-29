import type { WorkPrompt, WorkSessionEventRecord } from "@ocw/contracts";
import type { Item } from "./event-stream";
import { foldEarlier, type Segment, type SegmentEntry, stepEntries, type TurnView } from "./timeline-model";

/** Presentation preferences do not change the underlying stream. */
export const streamModes = ["normal", "verbose", "summary"] as const;
export type StreamMode = (typeof streamModes)[number];

export const modeLabels: Record<StreamMode, string> = {
  normal: "Normal",
  verbose: "Verbose",
  summary: "Summary",
};

/** A previously delivered prefix can overlap a refresh. Keep the ordered fast path allocation-free. */
export function orderedEvents(events: readonly WorkSessionEventRecord[]) {
  if (!events.some((entry, index) => index > 0 && entry.seq <= events[index - 1]!.seq)) return events;
  const bySeq = new Map<number, WorkSessionEventRecord>();
  for (const entry of events) if (!bySeq.has(entry.seq)) bySeq.set(entry.seq, entry);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

// The shared timeline carries category and success only. Never restore arguments
// or tool output from old cached records when a reader changes display modes.
/**
 * 07.42-17: the API's word for the runtime's own row of a connector call. `connector.call` is that call's only row, so
 * this one is never drawn.
 */
export const CONNECTOR_TOOL = "Connector";
const categories = new Set([
  "Bash",
  "Read",
  "Write",
  "Edit",
  "Grep",
  "Glob",
  "WebSearch",
  "WebFetch",
  "Workspace",
]);
export function toolCategory(name: string) {
  return categories.has(name) ? name : "Tool";
}

/** A cut can omit the original session start, including the first part of a turn. */
export function missingStart(events: readonly WorkSessionEventRecord[]) {
  return events.length > 0 && !events.some(({ event }) => event.type === "session.started");
}

const delivery = { queue: "Queue", steer: "Steer", interrupt: "Interrupt" } as const;
export function promptDelivery(prompt: Pick<WorkPrompt, "requestedMode" | "executionMode">) {
  const { requestedMode, executionMode } = prompt;
  if (!requestedMode || requestedMode === executionMode || (requestedMode === "queue" && !executionMode))
    return null;
  const actual =
    executionMode === "queue" ? "Ran from queue" : executionMode ? delivery[executionMode] : null;
  return [`Requested ${delivery[requestedMode]}`, actual].filter(Boolean).join(" · ");
}

export interface ReadingSpot {
  key: string;
  top: number;
  bottom: number;
}
/** Preserve the first visible turn, or the nearest surviving one after a replacement. */
export function readingAnchor(before: readonly ReadingSpot[], surviving: ReadonlySet<string>) {
  const current = before.findIndex(({ bottom }) => bottom > 0);
  if (current < 0) return null;
  for (let offset = 0; offset < before.length; offset++) {
    const next = before[current + offset];
    if (next && surviving.has(next.key)) return next;
    const previous = before[current - offset];
    if (previous && surviving.has(previous.key)) return previous;
  }
  return null;
}

function keepInSummary(item: Item) {
  switch (item.kind) {
    case "tool":
      return item.done?.ok === false;
    case "approval":
      return item.approval?.status !== "approved";
    case "connector":
      return item.state !== "ok";
    case "assistant":
      return !!item.interrupted || !!item.streaming;
    case "thinking":
      // One without text is no step, so it is nothing to reveal either.
      return !item.text.trim();
    default:
      return true;
  }
}

export function hasSummaryDetails(view: TurnView) {
  return view.turn.items.some((item) => !keepInSummary(item));
}

export interface DisplaySegment extends Segment {
  fold: boolean;
}

const itemsOf = (entry: SegmentEntry): readonly Item[] =>
  entry.kind === "item"
    ? [entry.item]
    : entry.kind === "earlier"
      ? entry.entries.flatMap(itemsOf)
      : entry.members;

/** Normal keeps the existing folds, and folds the first part of a long run. Verbose merges pinned notes, thoughts and
 * group members in the order in which they arrived, without changing the memoized source. */
export function projectTurn(view: TurnView, mode: StreamMode, expanded = false): DisplaySegment[] {
  if (mode === "normal")
    return view.segments.map((segment) => ({
      ...segment,
      entries: foldEarlier(segment.entries),
      fold: segment.done,
    }));
  const rank = new Map(view.turn.items.map((item, index) => [item.key, index]));
  return view.segments.map((segment) => {
    const steps = segment.entries.flatMap(itemsOf);
    steps.push(...segment.pinned);
    steps.sort((a, b) => rank.get(a.key)! - rank.get(b.key)!);
    const shown = mode === "summary" && !expanded ? steps.filter(keepInSummary) : steps;
    return {
      ...segment,
      fold: false,
      pinned: [],
      entries: stepEntries(shown),
    };
  });
}
