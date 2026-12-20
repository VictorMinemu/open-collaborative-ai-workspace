import { createHmac } from "node:crypto";
import {
  canonicalJson,
  MeetingCalendarChoice,
  MeetingCalendarEvent,
  MeetingCalendarPage,
  MeetingCursor,
  MeetingRecordingPage,
  MeetingSource,
  MeetingSourceId,
  MeetingUnavailable,
  RecordingSelection,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { z } from "zod";
import type { Core } from "../../core";
import { open, seal } from "../../lib/crypto";
import { egressFor } from "../../lib/egress";
import { HttpError } from "../../lib/errors";
import { accessTokenFor, perMemberServer, touchConnection } from "./credentials";
import { callTool, listTools, McpUpstreamError } from "./mcp-client";
import { type MeetingReader, meetingAccess, requireMeetingAccess } from "./meeting-access";
import { type MeetingMethod, pinnedTool, readTranscriptPage, refuseMeeting } from "./meeting-protocol";

const cursorValue = z.strictObject({ after: MeetingCursor.max(768), expires: z.number().int() });
const packet = z.strictObject({ ciphertext: z.string(), iv: z.string(), tag: z.string() });
const refused = z.strictObject({ error: MeetingUnavailable });
const eventChoice = MeetingSource.extend({ calendarId: MeetingSourceId, id: MeetingSourceId });
type Operation = { method: MeetingMethod; args: Record<string, string> };

/** A page handle is opaque and tied to both the selected account and the exact read, including its revision. */
function pages(core: Core, viewer: MeetingReader, source: MeetingSource, op: Operation) {
  const key = createHmac("sha256", core.env.BETTER_AUTH_SECRET).update("ocw.meeting-cursor.v1").digest();
  const aad = canonicalJson([viewer.organizationId, viewer.userId, source, op]);
  return {
    decode(cursor: string) {
      try {
        const sealed = packet.parse(
          JSON.parse(Buffer.from(MeetingCursor.parse(cursor), "base64url").toString("utf8")),
        );
        const page = cursorValue.parse(JSON.parse(open(key, sealed, aad)));
        if (page.expires > Date.now()) return page.after;
      } catch {
        /* The same response for an expired, damaged or differently scoped cursor. */
      }
      throw refuseMeeting("cursor_invalid");
    },
    encode(after: string | null) {
      if (after === null) return null;
      const data = cursorValue.safeParse({ after, expires: Date.now() + 15 * 60_000 });
      if (!data.success) throw refuseMeeting("unsupported");
      return Buffer.from(JSON.stringify(seal(key, JSON.stringify(data.data), aad))).toString("base64url");
    },
  };
}

function upstreamFailure(error: unknown) {
  if (error instanceof HttpError) return error;
  if (error instanceof McpUpstreamError && ["unauthorized", "insufficient_scope"].includes(error.code))
    return refuseMeeting("needs_reconnect");
  return refuseMeeting("unavailable");
}

export function meetingSource(core: Core, viewer: MeetingReader) {
  const { organizationId, userId } = viewer;
  async function request<T extends { next?: string | null }>(
    binding: MeetingSource,
    op: Operation,
    parse: (raw: unknown) => T,
    cursor?: string,
    signal?: AbortSignal,
  ) {
    const source = MeetingSource.parse(binding);
    const { serverId, account } = source;
    const connectionId = account.slice(8);
    const key = { organizationId, userId, serverId, connectionId };
    const scope = pages(core, viewer, source, op);
    const args = cursor === undefined ? op.args : { ...op.args, cursor: scope.decode(cursor) };
    const check = (tx: Tx) => requireMeetingAccess(core, tx, viewer, source, op.method);
    const { url } = await core.db.withTenant(viewer, check);
    const audit = (tx: Tx, result: "success" | "error") =>
      core.audit.record(tx, {
        action: "meeting.source_read",
        resourceType: "connector_connection",
        resourceId: connectionId,
        result,
        metadata: { serverId, operation: op.method },
      });
    try {
      const token = await accessTokenFor(core, key);
      if (!token.ok) throw refuseMeeting(token.reason);
      if (token.url !== url) throw refuseMeeting("changed");
      const target = { url, transport: "streamable-http" as const };
      const auth = { headerName: token.headerName, headerValue: token.headerValue };
      const egress = egressFor(core.env);
      const deadline = AbortSignal.timeout(8000);
      const opts = { timeoutMs: 8000, signal: signal ? AbortSignal.any([signal, deadline]) : deadline };
      await core.db.withTenant(viewer, check);
      const catalog = (await listTools(egress, target, auth, opts)).filter((t) => t.name === op.method);
      if (catalog.length !== 1 || !catalog[0] || !pinnedTool(catalog[0], op.method))
        throw refuseMeeting("unsupported");
      await core.db.withTenant(viewer, check);
      opts.signal.throwIfAborted();
      const response = await callTool(
        egress,
        target,
        auth,
        { name: op.method, arguments: args },
        { ...opts, redact: token.secretParts },
      );
      if (response.truncated) throw refuseMeeting("too_large");
      if (response.isError) throw refuseMeeting("unavailable");
      const raw: unknown = JSON.parse(response.content);
      const error = refused.safeParse(raw);
      if (error.success) throw refuseMeeting(error.data.error);
      const result = parse(raw);
      if (result.next) result.next = scope.encode(result.next);
      await core.db.withTenant(viewer, async (tx) => {
        // Take the parent first, then the write lock on this account. Two readers
        // must not both upgrade a shared connection lock to update lastUsedAt.
        await perMemberServer(tx, serverId, true);
        await touchConnection(tx, key);
        await requireMeetingAccess(core, tx, viewer, source, op.method, true);
        opts.signal.throwIfAborted();
        await audit(tx, "success");
      });
      return result;
    } catch (error) {
      await core.db.withTenant(viewer, (tx) => audit(tx, "error"));
      throw upstreamFailure(error);
    }
  }
  return {
    accounts: () =>
      core.db.withTenant(viewer, async (tx) => (await meetingAccess(core, tx, viewer)).map((x) => x.account)),
    async assertAccess(tx: Tx, binding: MeetingSource, kind: "recording" | "calendar") {
      await requireMeetingAccess(
        core,
        tx,
        viewer,
        MeetingSource.parse(binding),
        kind === "recording" ? "plaud_transcript_read" : "calendar_instance_read",
        true,
      );
    },
    recordings: (binding: MeetingSource, cursor?: string, signal?: AbortSignal) =>
      request(
        binding,
        { method: "plaud_recordings_list", args: {} },
        (raw) => MeetingRecordingPage.parse(raw),
        cursor,
        signal,
      ),
    transcript: (value: RecordingSelection, cursor?: string, signal?: AbortSignal) => {
      const { id, revision, ...binding } = RecordingSelection.parse(value);
      return request(
        binding,
        { method: "plaud_transcript_read", args: { id, revision } },
        (raw) => readTranscriptPage(raw, { id, revision }),
        cursor,
        signal,
      );
    },
    calendar: (value: MeetingCalendarChoice, signal?: AbortSignal) => {
      const { calendarId, cursor, ...binding } = MeetingCalendarChoice.parse(value);
      return request(
        binding,
        { method: "calendar_instances_list", args: { calendarId } },
        (raw) => {
          const list = MeetingCalendarPage.parse(raw);
          if (list.items.some((event) => event.calendarId !== calendarId)) throw refuseMeeting("changed");
          return list;
        },
        cursor,
        signal,
      );
    },
    async event(value: z.infer<typeof eventChoice>, signal?: AbortSignal) {
      const { calendarId, id, ...binding } = eventChoice.parse(value);
      const result = await request(
        binding,
        { method: "calendar_instance_read", args: { calendarId, id } },
        (raw) => {
          const event = MeetingCalendarEvent.parse(raw);
          if (event.calendarId !== calendarId || event.id !== id) throw refuseMeeting("changed");
          return { event, next: null };
        },
        undefined,
        signal,
      );
      return result.event;
    },
  };
}
