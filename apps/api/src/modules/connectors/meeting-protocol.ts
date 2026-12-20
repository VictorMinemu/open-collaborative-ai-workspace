import {
  canonicalJson,
  MeetingCursor,
  MeetingRange,
  MeetingSourceId,
  type MeetingUnavailable,
} from "@ocw/contracts";
import { z } from "zod";
import { HttpError } from "../../lib/errors";

/** OCW's opt-in connector adapter. A matching name without the exact read-only schema is never sufficient. */
const operations = {
  plaud_recordings_list: { required: [], optional: ["cursor"] },
  plaud_transcript_read: { required: ["id", "revision"], optional: ["cursor"] },
  calendar_instances_list: { required: ["calendarId"], optional: ["cursor"] },
  calendar_instance_read: { required: ["calendarId", "id"], optional: [] },
} as const;
export type MeetingMethod = keyof typeof operations;
export function meetingTool(name: string): MeetingMethod | null {
  return Object.hasOwn(operations, name) ? (name as MeetingMethod) : null;
}
export function pinnedTool(
  tool: { name: string; inputSchema: object | null; readOnly: boolean; destructive: boolean },
  name: MeetingMethod,
) {
  if (tool.name !== name || tool.readOnly !== true || tool.destructive !== false || !tool.inputSchema)
    return false;
  const { required, optional } = operations[name];
  const schema = {
    type: "object",
    required,
    additionalProperties: false,
    properties: Object.fromEntries([...required, ...optional].map((p) => [p, { type: "string" }])),
  };
  return canonicalJson(tool.inputSchema) === canonicalJson(schema);
}
const refusals: Record<MeetingUnavailable, [number, string]> = {
  not_connected: [404, "This recording or calendar is unavailable."],
  needs_reconnect: [409, "Reconnect this account and select the source again."],
  approval_required: [
    403,
    "This connector action requires approval. Use the original review or choose a different source.",
  ],
  unreadable: [404, "This source is unavailable."],
  not_transcribed: [409, "No generated transcript is available. You can upload audio instead."],
  processing: [409, "The transcript is still being prepared. Try again later."],
  partial: [409, "The transcript is incomplete. Try again later or upload audio."],
  empty: [409, "The selected transcript is empty. Choose a different recording or upload audio."],
  too_large: [413, "The selected content is too large. Try a shorter recording."],
  changed: [409, "The source changed. Refresh and select it again."],
  cursor_invalid: [409, "This list changed. Refresh it and try again."],
  unsupported: [409, "This account does not support the required read-only meeting tools."],
  unavailable: [503, "The selected service is temporarily unavailable. Try again later."],
};
export function refuseMeeting(reason: MeetingUnavailable) {
  const [status, message] = refusals[reason];
  return new HttpError(status, "meeting_" + reason, message);
}
const transcriptPage = z.strictObject({
  id: MeetingSourceId,
  revision: MeetingSourceId,
  next: MeetingCursor.nullable(),
  ranges: z.array(MeetingRange).min(1).max(500),
});
export function readTranscriptPage(value: unknown, selection: { id: string; revision: string }) {
  const page = transcriptPage.safeParse(value);
  if (!page.success) throw refuseMeeting("partial");
  if (page.data.id !== selection.id || page.data.revision !== selection.revision)
    throw refuseMeeting("changed");
  return page.data;
}
