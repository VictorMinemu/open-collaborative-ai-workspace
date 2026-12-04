# ADR-0053: Work Zone timeline: every prompt in the chat, visible steers, a compact work log and thinking

## Status

Status: Accepted. **Date:** 2026-12-04. **Deciders:** Víctor Ruiz (Autofy Labs). Requested by the owner on 2026-12-04
after using v0.5.7, with a screenshot ("No me gusta cómo está hecho lo del steer. Quiero que cuando alguien escriba en
el chat, siempre salga en el chat. Las tool calls tienen que aparecer agrupadas, con el thinking, que no ocupen tanto
…"), and decided under the owner's standing autonomy grant: decisions D-01 … D-09 in
`.planning/phases/07.13.1.1.6-work-zone-timeline-queued-prompts-inline-with-steer-compact-work-log-and-thinking/07.13.1.1.6-CONTEXT.md`.
First shipped in v0.5.9.

**Extends, without editing it:** [ADR-0051](0051-steer-a-running-work-zone-turn.md) § 8 (the web) and § 5 (the Claude
Code join). Its route, refusals, arbiter, cost and approval rules are unchanged.
**Supersedes:** none. **Amends:** no accepted ADR.

**Builds on:** [ADR-0013](0013-work-zone-session-settings-protocol.md) (the Unified Session Event Protocol: one more
device-written event), ADR-0051 (steer), [ADR-0016](0016-chat-search-and-renderer.md) (one `<Markdown>`; thoughts
render as plain text).

## Context

- **A prompt sent while a turn ran was not in the chat.** It lived only in the Queue side panel, with a Steer button
  and a "Steering…" pill. The steered prompt entered the timeline only after `prompt.steered`, appended inside the
  turn's items, so it disappeared when the turn folded. The person who sent it could not see where it landed.
- **"Steering…" looked stuck.** Claude Code reads a steer only between tool steps (ADR-0051 § 5). During a long Bash
  the pill did not change, and the 07.13.1.1.4 join (an assistant frame's `user_message_uuids`) rarely fires mid-turn:
  with SDK 0.3.282 only the turn's first top-level assistant message carries the uuids, and the `result` lists every
  folded one. In practice "Steering…" lasted until the turn ended.
- **The work log was long and said nothing about intent.** Each tool was a full `ToolCard` inside "{n} tool calls",
  open while running; there was no thinking at all (no reasoning event in `packages/contracts/src/session-events.ts`),
  so a reader could not tell what the agent was doing when someone steered it.
- **The reference.** T3 Code (read for UX only; no code copied) shows queued messages inline at the end of the
  timeline as dashed bubbles with a quiet "Send now" row, 3 then "Show all N queued"; a steered message is a normal
  bubble with a muted "Steer · waiting to be read" marker that becomes "Steer" once read; the live work shows "Working
  for {timer}", one row for the latest tool and the latest thought; settled runs of tools are one summary in words; a
  finished turn folds into "Worked for {duration}", and a steer splits it into "Worked for" / "Continued for".
- **What the runtimes give.** Claude Code streams `thinking` and `redacted_thinking` content blocks in assistant
  frames; its own display setting decides whether thinking text is shown or omitted. Codex app-server completes a
  `reasoning` item with `summary: string[]` (what the model chose to summarize) and `content: string[]` (raw
  reasoning); its reasoning-summary setting decides whether summaries exist. Claude Code 2.1.336's output generator
  writes a folded `queued_command` back as a replayed user frame (`type: "user"`, `isReplay: true`, `uuid` = the
  command's uuid) only when `replayUserMessages` is on; SDK 0.3.282 never passes `--replay-user-messages` itself.

## Decision

### 1. Every prompt is in the chat (D-01, D-06)

- **Queued prompts render at the end of the timeline**, after the running turn, in queue order (`queuedPrompts`, the
  Queue panel's order), as dashed bubbles with their author and files (`queued-bubbles.tsx`, testid
  `timeline-queued`). The first `QUEUED_SHOWN` = 3 show, then "Show all N queued" (`showAllQueuedLabel`).
- **A quiet row under each** (`timeline-queued-actions`): **Steer** when a steer is possible (`session.steerable`, a
  turn running, a person's prompt, no files; else "Files wait for the next turn"), **Edit**, **Remove** and "#n in
  queue" (`queuePositionLabel`). The row calls the same mutations, bodies and toast rules as the panel's `QueuedItem`
  (`useSteerPrompt`, `useUpdatePrompt`), so who may act is unchanged: Steer needs `work_session.prompt`
  (ADR-0051 § 1) and the API decides Edit and Remove.
- **The shortcut.** ⌘/Ctrl+Shift+Enter in an empty composer steers the first steerable queued prompt
  (`firstSteerable`); with text it keeps ADR-0051's queue-and-steer (`composerShortcut`). Enter still queues.
- **The composer hint** says where the prompt goes: "Will show in the chat · Steer to send it now" when it can steer,
  else "Will show in the chat · #n in queue" (`composerQueueHint`).
- **The Queue side panel stays** (reorder, bulk view, Steer). No existing UI is removed.

### 2. Visible steer states (D-02)

- **The split point is the join.** A steer not joined yet waits at the end of its turn, after the live work block,
  with its marker; the work that was running when it was sent stays live and visible above it. When the device
  confirms `prompt.steered` the bubble sits at that event's position in the turn, so nothing above it moves.
- **One marker, five sentences** (`STEER_MARK_TEXT`, testid `steer-mark` with `data-state` = `SteerMark`):
  `waiting` "Steer · waiting to be read" (spinner; tooltip `STEER_WAITING_TOOLTIP` "The agent reads it after the
  current step finishes"), `received` "Steer received" (check, emerald, AA in both themes), `own_turn` "Ran as the
  next turn", `failed` "Steer failed · it was not run", `cancelled` "Steer cancelled · the turn was stopped". The
  marks are not live regions themselves: one persistent, visually hidden polite region per stream (`SteerAnnouncer`,
  testid `steer-announcer`) says "Steer received" when a steer moves from waiting to joined. The waiting mark is a tab
  stop, so its tooltip opens from the keyboard.
- **A steer seen joining before any work** sits right after the turn's prompt (`TurnView.before`), never after an
  empty "Worked for 0s" fold; the turn's work then starts at the join as "Worked for".
- **A steer the runtime coalesced into a turn joins it.** When a turn's `result` lists a steer the Claude Code adapter
  had kept for its own turn, the adapter sends `prompt.steered` into that turn and the zero-usage completion, never
  `prompt.started`, so it never reads "Ran as the next turn".
- **"Ran as the next turn" comes from the API.** The stored `prompt.started` carries `fromSteer: true` exactly when
  the prompt was steered and ran as its own turn. The API alone writes it (`startedEvent` in
  `apps/api/src/modules/work-session/service.ts`, from `work_prompts.steered_into` as the prompt starts); any value a
  device sends is dropped. No migration: the column is ADR-0051's. It survives a reload and reads the same for every
  viewer.
- **Failed or cancelled, from the API.** The stored `prompt.completed` carries `steerEnded: true` exactly when the
  prompt was still a steer on its way as it ended (`dispatched` with `steeredInto` set: never joined, never started).
  The API alone writes it (`completedEvent` in `service.ts`, read before `apply` clears `steered_into`); a device's
  value is dropped. Only then does the bubble show the failed or cancelled sentence (`steerEnded` on the prompt item).
  Zero usage alone never does: a turn that crashed or was stopped also ends with zero usage, and its start may be
  outside the loaded window.

### 3. `assistant.thinking` (D-03)

- **One new Unified Session Event**, `assistant.thinking { promptId, text }`
  (`packages/contracts/src/session-events.ts`): `promptId` 1-128 chars, `text` at most
  `ASSISTANT_THINKING_MAX_CHARS` = 16 000 chars. Empty text means the runtime thought without showing it; the timeline
  then says "Thinking" with no text. Device-written and persisted like
  `assistant.message`: neither ephemeral nor server-only, stored on `ws:<id>` through the existing `onEvent`
  device-ownership check and the session lock, replayed in `GET /work-sessions/:id` and on the live topic.
- **One event per finished thought**, never a stream of deltas: a thought is short, and one event keeps the stream
  and its replay simple.
- **Bounded twice, after redaction.** The daemon's `sanitizeEvent` (`apps/local-runtime/src/sanitize.ts`) first runs
  `contain()` and `redact()` on the thought, then cuts it to `THINKING_MAX_BYTES` = 8 KiB (`truncateAtBoundary`: at the
  last whitespace near the bound, with the truncation marker), so a credential across the cut never leaves as a bare
  prefix. Tool output gets the same order (4 KiB after redaction; the mappers keep only a 64 KiB memory guard). The
  contract refuses anything over 16 000 chars.
- **The thought's `promptId` is checked.** The API stores the device's `promptId` only when it names an in-flight
  prompt of that session, else "unknown" (`thoughtEvent`); the web places thoughts by position.
- **Sources.** Claude Code: each top-level `thinking` block gives its text; a `redacted_thinking` block or an empty
  thinking block gives `text: ""`; sub-agent frames give none; `system/thinking_tokens` stays ignored. Codex: the
  `item/completed` of a `reasoning` item gives its `summary` parts joined by a blank line (empty when there are
  none), **never its `content`**: raw reasoning never leaves the device. Reasoning is an allow-list: any other
  notification whose method names reasoning, or whose params carry a `type: "reasoning"` item at any depth, is dropped
  instead of being forwarded as `runtime.raw`, so a newer app-server cannot leak it. With no current prompt the
  `promptId` is "unknown", as for other events.
- **Sanitized on the device.** The daemon's `sanitizeEvent` runs `contain()` and `redact()` on the thought's text like
  on every outbound string (principles 7 and 8): absolute host paths become repo-relative, credentials are redacted.
- **Not for bots, not for memory.** A bot's read of a session (`apps/api/src/modules/work-session/bot-read.ts`) and the
  work memory summaries (`apps/api/src/modules/work-memory/summarize.ts`) read `assistant.message` only; thoughts are
  for the people watching the session.
- **No thinking setting changes.** No launch or display option for thinking is added: Claude Code's own thinking
  display and Codex's reasoning-summary setting decide whether text arrives (settings come from the runtime-reported
  catalog, AGENTS.md). The fake runtime emits one thought per turn (`FAKE_THINKING_TEXT`).

### 4. The compact work log (D-04)

- **Work groups.** Within a turn, consecutive tool calls, thoughts and resolved approvals form one work group
  (`buildTurnView(turn, prompts)` in `apps/web/components/work-zone/timeline-model.ts`, a pure function). Assistant
  text between tool runs stays visible as its own rows while the turn runs; pending approvals and errors are never
  inside a group.
- **A summary in words** per group (`workSummary`): "Read 4 files, ran 3 commands, searched the web 3 times"; also
  "edited N files", "searched the code", "fetched N pages", "used the browser", "updated the plan", "ran N
  subagents", and "used N other tools" for the rest. A settled group is one collapsed row (`tool-group`) that expands
  to compact rows (`tool-card`), each expanding to today's `ToolCard` details (`tool-details`).
- **The live block.** A running turn ends with one block: "Working for {timer}" (`workingLabel`, from the turn's
  start; testid `working`, replacing "{Runtime} is working…" when a turn is loaded), the latest thought as one muted
  line (`ThoughtLine`: brain icon, 2-line clamp) and only the latest tool as a compact row that shimmers while it
  runs; earlier tools of the live group are one summary row.
- **Folds.** When a segment is done, its work folds into "Worked for {duration}" (`turn-summary`); the final answer
  stays visible. A steer splits the turn: work before → "Worked for X", the steer bubble (`steered-prompt`, never
  inside a fold), work after → "Continued for X" (`turn-continued`, measured from the join to the turn's end;
  `segmentLabel`). Folds hide with the `hidden` attribute and never unmount. A steer confirmed after the answer (the
  `result`'s receipt, or a late join) and a thought are not work: the answer is never folded away behind them, and a
  late join closes its segment at the turn's end.
- **Never folded away:** the agent's notes between tool runs (D-04), pending approvals, errors and account switches of
  a done segment are pinned below its fold.
- **Only the running turn is live.** `liveTurnId` picks the last open turn, and only while the session runs turns;
  `buildTurnView` takes that as `running`. A turn left without `prompt.completed` (a device that died without
  `finish()`) never ticks "Working for…" and keeps its last tool in its group. The live block shows the running
  segment's thought and tool, plus a command still running from before a join (Codex joins mid-command).
- **Thoughts without text.** A group of thoughts only, none with text (Codex summaries off; redacted thinking), is one
  muted "Thinking" line with nothing to expand.

### 5. The Claude Code receipt (D-05)

- **Why the old join was late.** Assistant frames do not echo a folded steer mid-turn: on a turn started by a typed
  prompt, only its first top-level assistant message carries `user_message_uuid(s)`, and the `result` lists every
  folded uuid. So ADR-0051 § 5's join usually came with the `result`.
- **The CLI's replay.** The adapter launches every session (bypass or not) with
  `extraArgs: { "replay-user-messages": null }` (`launchOptions` in `apps/local-runtime/src/claude/claude-runtime.ts`).
  With it, Claude Code writes a folded `queued_command` back as
  `{ type: "user", uuid: <the steer's id>, isReplay: true }` between tool rounds, right after the step's tool result.
  The mapper drops replays: they produce no event of their own.
- **Receipt, step, fold.** Every checked CLI also replays a message when it takes it from its input and holds it
  (plan 03), and the daemon reads frames with lag, so a tool result it reads after the send may have been written
  before the CLI took the steer. A pending steer therefore joins on a replay only through this order: its first
  replay is the receipt (`receiptSeen`, never a join); a top-level, non-replay tool result read after that receipt
  sets `afterStep`; its next replay is the fold and joins. A tool result read before the receipt never counts.
- **Checked at the turn's end.** A fold-replay join that the turn's `result` leaves out of a non-empty
  `user_message_uuids` is asked once with `cancel_async_message`: withdrawn (the CLI still held it, the model never
  read it) ends failed and is never run; otherwise it ends with the turn. A steer is never completed while the CLI
  will still run it.
- **`user_message_uuids` on documented frames only.** An `assistant`, `stream_event` or `result` frame (the types
  `sdk.d.ts` 0.3.282 documents the field on) listing the steer in `user_message_uuids` (else `user_message_uuid`)
  joins it too; a system, user or rate-limit frame never does. Either way `prompt.steered` is emitted once.
- **The own-turn wait.** A replay frame whose uuid is not the kept steer's prompt id never starts that steer's own
  turn (`ownWait`); its own replay, or any other first frame, does, as in ADR-0051.
- **Versions.** The replay of a folded `queued_command` under `replayUserMessages` was confirmed in Claude Code
  2.1.336's output generator while planning; the offline fixture is
  `claude-code-2.1.336.steer-echo.synthetic.sdk.jsonl` (synthetic, derived from that generator and the SDK 0.3.282
  types). The phase's plan 03 SUMMARY records the installed versions checked.
- **Fallback.** A CLI that does not replay still confirms through the `result` (ADR-0051 § 5): the web shows "Steer ·
  waiting to be read" until the turn ends, then "Steer received" or "Ran as the next turn". Nothing is lost or run
  twice; only the receipt is later.
- **Codex is unchanged.** `turn/steer` already confirms at once (ADR-0051 § 4).

### 6. Quality (D-07)

- **Touch and keyboard.** The clickable texts (Steer, Edit, Remove, "Show all N queued") and the fold, work group and
  compact tool rows have a 44 px hit area below 1024 px through padding, not visual size, and are keyboard reachable
  with names.
- **Announced.** "Steer received" is said by the stream's one persistent polite region (`SteerAnnouncer`); axe is
  clean on the timeline in both themes; no sideways scroll at 390 px.
- **No jumps.** The scroll is anchored when a bubble moves (queued → waiting, waiting → received while its turn folds
  above it), for a viewer near the bottom who saw it; a viewer reading earlier turns is never moved.
- **Smooth with long sessions.** The model is memoized on the stored events, prompts, approvals and names only;
  streamed text is a separate tail (`streamingTail`) handed to the open turn, and turns are memoized, so a delta never
  rebuilds the model or re-renders done turns. 200+ events stay smooth. The "Working for" timer ticks in its own small
  component (`useNow`), not the whole stream.

## Extends, without editing

| Clause (verbatim) | Where | What now applies | What stays |
| --- | --- | --- | --- |
| "**"Steering…"** while the prompt is `dispatched` with `steeredInto`: it keeps its place in the queue with no actions. Once joined (`running` with `steeredInto`) it leaves the queue and appears inside the running turn's timeline, attributed to its author with a **Steered** mark" | ADR-0051 § 8 | A steer leaves the queued bubbles at once and waits at the end of its turn as "Steer · waiting to be read"; once joined it is a bubble at its join position, outside any fold, marked "Steer received" (§ 2). | The Queue panel, its Steer and "Steering…"; who may steer; the races kept silent. |
| "**Joined by the echo.** An assistant or result message of the running turn whose `user_message_uuids` (else `user_message_uuid`) lists the steer marks it joined" | ADR-0051 § 5 | An assistant, `stream_event` or result frame's `user_message_uuids`, or the CLI's fold replay (after its receipt replay and a later tool result), joins it; a coalesced kept steer joins the turn that ran it (§ 5). | `priority: "next"`, never `"now"`; at most once; the cancel and 30 s rules. |

## Consequences

### Positive

- Whatever anyone writes shows in the chat at once, and a steer shows where it landed and whether the agent has it.
- A turn reads as what the agent thought and did, in a few lines, instead of a wall of tool cards; the detail is one
  click away.
- A Claude Code steer read after a long command turns "received" when the CLI takes it, not when the turn ends.
- One more event, no new column, no new route, no permission change.

### Compatibility

- **Older daemons** (before 0.5.9) send no thoughts and confirm Claude Code steers only at the turn's end (the
  fallback in § 5). Their sessions show the new timeline without thought lines.
- **An older API** drops an `assistant.thinking` frame and answers `invalid_frame` (unknown event type,
  `apps/api/src/modules/device/link.ts`); each event rides its own frame, so the rest of the turn is unaffected. An
  older API also writes no `fromSteer`, so no "Ran as the next turn" marker.
- **An older web** ignores the new event and the new field (unknown events and fields).
- **The fake runtime** emits one thought per turn and, with `OCW_RUNTIME_FAKE_STEER_AT_STEP=1` plus
  `OCW_RUNTIME_FAKE_HOLD_FILE`, holds a steer until the held step ends, so the CI e2e sees "waiting to be read" before
  "Steer received". Without the variable it joins at once, as in ADR-0051.

### Limits

- **Thought text depends on each runtime's own setting.** Claude Code may omit or redact thinking; Codex summaries may
  be empty. The timeline then says "Thinking" with no text.
- **"Ran as the next turn" only for steers started after this release.** Older stored `prompt.started` events carry
  no `fromSteer`.
- **Claude Code still reads a steer only between tool steps** (ADR-0051 § 5). "Steer · waiting to be read" and its
  tooltip say so; a long command delays it.

### Deferred

Steer as the composer default (`followUpBehavior`) as a per-user setting; showing thinking for bots' sessions in chat
cards; per-group timestamps beyond the fold rows.

### Validation

By plan: 01 the contracts (`work-timeline.test.ts`: the event, its bound, `fromSteer`), API persistence and replay on
real PostgreSQL (`thinking.int.test.ts`: stored, replayed in order, another device's frame dropped, the bot read
without the thought; `steer.int.test.ts`: `fromSteer` stamped only by the API) and the fake runtime
(`fake-runtime.test.ts`); 02 the pure timeline model (`timeline-model.test.ts`: segments split by steers, summaries in
words, the live block, queued prompts, marks; `event-stream.test.ts`, `steer.test.ts`); 03 offline adapter tests with
synthetic fixtures (`claude-code-2.1.332.thinking.synthetic.sdk.jsonl`,
`claude-code-2.1.336.steer-echo.synthetic.sdk.jsonl`, `codex-0.172.0.reasoning.synthetic.rpc.jsonl`) and
`sanitize.test.ts`; 04 web component tests for the rows, the queued bubbles and the composer; 05 the CI-only e2e
`e2e/tests/work-zone-timeline.spec.ts` (a prompt queued while the fake holds a turn shows in the chat with Steer →
"Steer · waiting to be read" → "Steer received" → "Worked for" / "Continued for"; axe in both themes, 44 px targets,
no sideways scroll) with review screenshots `07131116-*` at 390 and 1440 px in both themes, and the steer, layout and
browser specs following the new UI; 06 these notes and the runtime at 0.5.9 (`bundle.test.ts`,
`check-runtime-version.mjs`). No test uses a real login, the real `~/.ocw` or a metered API. The owner's UAT confirms
thoughts and the early receipt on real Claude Code and Codex sessions.
