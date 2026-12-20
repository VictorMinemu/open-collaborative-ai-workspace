import { type MeetingRange, MeetingRanges, RecordingSelection } from "@ocw/contracts";
import type { Core } from "../../core";
import { meetingSource, refuseMeeting } from "../connectors";

type Reader = { organizationId: string; userId: string; sessionId?: string };

export async function verifyRecording(
  core: Core,
  viewer: Reader,
  selection: RecordingSelection,
  signal = AbortSignal.timeout(20000),
) {
  const { id, revision, ...binding } = RecordingSelection.parse(selection);
  const source = meetingSource(core, viewer);
  let cursor: string | undefined;
  for (let i = 0; i < 8; i++) {
    const page = await source.recordings(binding, cursor, signal);
    const selected = page.items.find((item) => item.id === id);
    if (selected) {
      if (selected.revision !== revision) throw refuseMeeting("changed");
      if (selected.status !== "ready") throw refuseMeeting(selected.status);
      return selected;
    }
    if (!page.next) throw refuseMeeting("unreadable");
    cursor = page.next;
  }
  throw refuseMeeting("too_large");
}

/** Raw ranges never cross a list, download, cache or persistence boundary. Discard the transient page set on every exit. */
export async function readSelectedTranscript<T>(
  core: Core,
  viewer: Reader,
  selection: RecordingSelection,
  consume: (ranges: MeetingRange[]) => Promise<T>,
) {
  const source = meetingSource(core, viewer);
  const signal = AbortSignal.timeout(30000);
  await verifyRecording(core, viewer, selection, signal);
  const ranges: MeetingRange[] = [];
  let bytes = 0;
  let cursor: string | undefined;
  try {
    for (let i = 0; i < 32; i++) {
      const page = await source.transcript(selection, cursor, signal);
      for (const range of page.ranges) {
        bytes += Buffer.byteLength(range.text) + (ranges.length ? 1 : 0);
        if (bytes > 262144 || ranges.length >= 500) throw refuseMeeting("too_large");
        if (range.id !== "r" + (ranges.length + 1) || range.startMs < (ranges.at(-1)?.endMs ?? 0))
          throw refuseMeeting("partial");
        ranges.push(range);
      }
      if (!page.next) {
        if (!MeetingRanges.safeParse(ranges).success) throw refuseMeeting("partial");
        await verifyRecording(core, viewer, selection, signal);
        return await consume(ranges);
      }
      cursor = page.next;
    }
    throw refuseMeeting("partial");
  } finally {
    ranges.length = 0;
  }
}
