# ADR-0088 · Work Zone session transcript and assistant recovery

## Status

Proposed. 2026-12-16.

## Context

Participants can reconnect while the same execution device continues a turn.
Provisional text can disappear with a connection and the most recent detail
window can omit the beginning of a long answer. A reader needs the exact
committed prefix, even after an interruption. Readers can lose access during
the read. The platform owns the session, its event stream and its audience.

## Decision

### Evidence and ordering

Use the existing tenant-scoped, append-only `ws:<sessionId>` stream. A command
receipt tracks execution. A device `localSeq` tracks durable observations on
that session. The API assigns the stream sequence at commit. An assistant
offset counts UTF-8 bytes in one sanitized answer, starting at zero with an
exclusive end. Keep these four positions independent.

Negotiate `assistantSegments: 1` on a signed Device Link with ordered resume,
event receipts and turn targets. Peers without the capability keep their
existing final-message recovery. A turn's issued execution attempt and a
message ID identify the answer within the session. Merge only normalized
assistant text on the device. Carry an unfinished Unicode scalar across
fragments and drop it if the turn ends before it can be completed. Bound
pending text to 32 messages per active session. Flush each nonempty range at
8 KiB, at one second from its first pending character, before its full
message and on interruption, detach or turn completion. Preserve complete
adapter messages. For a streamed Claude message, collect its text blocks up
to the device frame limit and seal them once at the message boundary. An
error or size overflow cannot promote partial text to a final answer.

Publish provisional deltas with their byte ranges only while live. Under the
session lock, the API checks the authenticated device and generation,
assigned session, active execution and exact next range. Only the API may
append an `assistant.checkpoint` from an `assistant.segment`. Acknowledge
durable observations only after commit. A duplicate cannot add text twice.
A gap requests the missing range and prevents later observations on that
link from advancing the session cursor past it. Replay retained evidence in
order. If the bounded device queue loses a range, discard the unusable
suffix, reconcile and wait for a genuine full answer. Keep any committed
prefix incomplete in the meantime.

### Snapshot and replay

Read the committed stream position before projecting detail. Limit its
ordered event window to 1,500 rows through that position. Also return
`assistantPrefixes` for unfinished answers anywhere in the same cut. Page
backward by at most 32 checkpoint rows at a time. The continuation
`checkpointCursor` on the detail GET binds the session, cutoff and exclusive
upper sequence. It conveys no access. A continuation keeps the original
`lastSeq` even when a final arrives after the first page.

Each range identifies its attempt and message, event positions, byte span
and full committed `highWater` at the cutoff. A terminal turn without a
final leaves an explicitly incomplete, interrupted answer. Reassemble by
byte position and count identical overlaps with the event window only once.
Refresh from the committed cut on a conflicting overlap or a hole. Replay
events after `lastSeq`. A full `assistant.message` supersedes all ranges
and provisional text for its key, including a revised answer. A delayed
delta cannot reopen that answer. The earlier stream rows remain immutable.

Apply the current Work Zone read decision before assembling a page and
again before returning it. Resolve visible fields for the current viewer
after loading the transcript. Preserve the administrator audit, private
folder, approval, retained workspace source and reasoning rules. Remove
restricted fields when a viewer loses the corresponding right.

### Transient output and history

Keep terminal bytes separate from assistant text. Only a currently
authorized terminal reader may receive bounded, sanitized command output
from an identified adapter command on the live connection. Store safe
lifecycle summaries. Exclude raw command output, private tool payloads,
absolute paths and credentials from the transcript and historical replay.
Apply the same projection to old rows. Preserve the separate
[reasoning policy](0053-work-zone-timeline-and-thinking.md) and the separate decision
for working tree changes.

History belongs only in Work Zone. Use authorized session titles, current
nonremoved prompts and finalized assistant messages once per message.
Exclude superseded drafts, partial checkpoints, reasoning, approvals,
diffs and tool output from matching. Recheck the viewer, session and
revision before returning any result. The session stream serves as the
transcript. Keep Work Zone out of ordinary chat messages, global search,
suggestions and embedding indexes under [ADR-0064](0064-unified-search-and-web-research.md).

## Consequences

Recovery may require multiple bounded reads. The snapshot query examines
the session's committed checkpoint and lifecycle metadata through the cut.
Only selected ranges enter the page. A disconnect can still lose a
provisional tail held only on the device. A reader must distinguish that
case from a completed answer. Terminal delivery, client reconciliation and
Work Zone history each need their own acceptance checks.
