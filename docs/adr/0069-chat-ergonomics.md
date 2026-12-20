# ADR-0069: Chat ergonomics: bot chat queue and steer, model and effort per chat, context refs and desktop quick chat

## Status

Accepted. Date 2026-12-13.

The owner requested items A7, A8, B1 and B9 of the Agentes OCW report and delegated implementation decisions
to the phase implementer. The implementation follows decisions D-01 through D-41 in the [phase context](../../.planning/phases/07.33-chat-ergonomics/07.33-CONTEXT.md),
including its research overrides, the [UI contract](../../.planning/phases/07.33-chat-ergonomics/07.33-UI-SPEC.md)
and [spikes S1, S2 and S3](../../.planning/phases/07.33-chat-ergonomics/07.33-SPIKES.md). The live cell check
determines the advertised capability.

## Context

A person can send another message while a bot works. Serializing two fully assembled requests in the cell left
the second request waiting invisibly, with a history that predated the first answer. Users also need to change
models without changing the bot for everyone, ask about the object in front of them without copying a transcript,
and open a private chat while working in another app.

## Decision

### A private bot chat has one active turn (D-01, D-02, D-03, D-04, D-05, D-06, D-35, D-41)

Apply this rule to a personal agent's DM, its other agent chats and team bot DMs under ADR-0059. Channel
mentions and the attributed multiplayer queue of ADR-0019 keep their respective delivery rules. Each human
post retains its own id, author and place in the permanent transcript. In a busy chat, write the message and
an item in `bot_chat_queue` in the same transaction. A retry of the same post returns its original result.
The eleventh waiting message fails before commit. The composer keeps the rejected draft.

Serialize posting, reordering, removal, joining and draining by taking the conversation stream lock and then
the per-agent, per-conversation advisory lock. The end of a turn, including Stop or failure, makes work due.
After commit, a new transaction as the waiting author rechecks membership, access, the bot and its policy.
The head has a stable derived event id. It gets fresh history, including the previous answer, with unsent,
removed and expired posts filtered out. The UI can display this question after that answer without changing
a sequence number. Removal leaves the original visible. The minute sweep retries interrupted drains, restores
unanswered joins after two minutes and expires unsent items at 24 hours. Lost turns use the existing 30-minute
liveness window.

### Steering is an explicit request (D-07, D-08, D-09, D-10, D-11, D-12, D-36)

Following ADR-0051, the API checks the human's right to post, the live turn, the queued item, its lack of
attachments and context, a limit of five joins and the cell's current subscription capability. The keyboard
shortcut posts first. A person confirms the join from the send control or the queued message, unless they
have chosen to skip that prompt on this device. Without a capable cell the action is **Run next**.
The optional `caps` field on an authenticated cell subscription advertises `steer: 1` only after the
pinned real-cell proof passes. A mixed, missing or expired capability fails closed.

The control frame carries the queued text only on the cell stream. Its two ids bind the request to an active
turn and one attempt. The plugin checks the agent, conversation and live run, then asks for
`queueModeOverride: "steer"` with the active tool list. No new grant, tool or approval changes hands. Only
`deferredToActiveRun === "steer"` confirms admission. A separate abort signal cancels an unsuccessful admission.
The `before_agent_run` hook blocks orphaned follow-ups and the configured default remains `followup`.
The report precedes turn completion. A successful join consumes no second turn or daily allowance. A decline,
Stop or timeout returns the item to the head. Replayed reports cannot reverse a decision. The API acknowledges
the cell without disclosing whether another tenant has the ids.

### Models, effort and cost (D-13, D-14, D-15, D-16, D-17, D-18, D-19, D-37, D-38, D-40)

No saved setting means the bot's existing default with no effort override. The chat's human can choose
Automatic or a fixed model. Save to `bot_chat_settings` and recheck at the start of the next turn, including
for queued posts. The picker and cell derive from the same bounded catalog, with the default first, the
personal policy or the team bot's configured list intersected with the organization catalog, and active
automation overrides reserved in the cell. There are at most 20 choices. Only `bot.configure` can change
a team bot's list. A removed choice falls back to the default with a visible notice. A failed cell patch
stops the run. Store the actual choice, model reference and effort on the turn for later display.

Cheapest prefers the least expensive fast model. Smartest selects the highest tier, breaking ties by price.
Balanced uses the default and can step up one tier for a long request, an attachment or context, a skill,
or a continuing task (ADR-0042). The router uses server facts and the shared price table. It makes no model
call. Apply the model with the existing ADR-0060 `sessions.patch` path. Pass `thinkingLevelOverride` for this
dispatch only, on known reasoning models. Automatic uses low, medium or high respectively for Cheapest,
Balanced or Smartest, unless the person pins a level.

Only the platform plugin may observe the model's token counts through `llm_output`. It sums the active
session's calls, includes cache reads in input, and sends counts and model identity on completion. The first
completion carrying usage writes one `agent_turn` usage record keyed by turn. The API owns attribution and
pricing under ADR-0018. A subscription or an unknown price gets no invented charge. The factor compares
30-day organization medians with at least 20 priced observations per model. Otherwise show an estimate using
4,000 input and 1,000 output tokens, or report unknown cost. The ten-minute cache contains organization
aggregates only. Automatic can show the chat's recent weighted mix.

### Ask about this (D-20, D-21, D-22, D-23, D-24, D-25)

Only an explicit action attaches a channel, thread or Work Zone session. The dock suggests the current
readable object in the owner's personal agent chat. Menu actions select the user's personal agent and focus
the composer. On phones they open a new chat with a one-use handoff. Typing a URL cannot manufacture an
attachment. Files keep the ADR-0061 file reference path. At most three structural context references attach
to the human message. A reference stores ids and an ordinal. A viewer's label and link are resolved when read.

The API checks each target on post and again as the original asker on every `ocw_context_read`. The
model supplies only the ordinal and an optional cursor for the triggering message. Apply the owning module's
read decision, check a thread's root and refuse unavailable objects with one sentence. The cell receives a
bounded, untrusted label before reading. The tool returns up to 50 channel messages, a root and 100 replies,
or a redacted session summary and 30 timeline entries, within 32 KiB. Cap successful reads at ten per live
turn under the turn lock. Treat returned text as outside content and carry the session-output restriction for
Work Zone reads. No tool can use context references to enumerate objects or approve its own actions
under ADR-0010 and ADR-0020. The agent still needs the applicable file, connector or skill decision
under ADR-0061, ADR-0062 and ADR-0063.

### Desktop quick chat (D-26, D-27, D-28, D-29, D-39)

After onboarding, register Option+Space on macOS or Control+Alt+Space elsewhere. Choices are platform-specific
and include Off. Keep config version 1, parse the optional shortcut defensively and release only owned keys.
The tray and Runtime menu remain available if the OS refuses registration. Center one sandboxed, always-on-top
window on the cursor's display. Main owns its 640 × 168 and 640 × 520 sizes. Escape and blur hide the window.
Unpairing, switching workspaces and quitting close it.

The first send creates a normal private agent chat. Follow-ups reuse it until New or an agent change.
The shared composer offers text and dictation. Browser users can open the same route without Electron.
The quick preload exposes only `ocw:quick-chat-hide`, `ocw:quick-chat-open-in-app` and
`ocw:quick-chat-size`. Check the exact window, top frame, origin and route,
then validate the argument. Main constructs navigation from a conversation id and the configured workspace.
There is no renderer-selected destination, privileged bridge or new listening socket.

### Boundaries and verification (D-30, D-31, D-32, D-33, D-34)

Use the existing resolver and the app role through `withTenant`. Migration `20261215073300_chat_ergonomics`
adds the queue, per-chat settings, reference rows and turn metadata. Force tenant isolation and add restrictive
owner policies. A narrowly scoped database function supplies only due ids to the minute sweep. Queue changes
invalidate only the author's view with a conversation id. Never put message text, steer text, names, labels,
paths or credentials in audit, invalidations, jobs or logs. Record ids, counts, flags and closed outcome codes.
The phase verification record distinguishes automated checks, the live cell verdict and owner review.

### Reconciliations

1. Use ERG-01 through ERG-08 from the context.
2. `0733-bot-model.spec.ts` owns the model, effort, answer and team picker screenshots.
3. The user-topic event is `bot_chat_queue.changed`.
4. Size requires a third checked IPC call, `ocw:quick-chat-size`, with a closed argument.
5. The thread action is a labeled icon button.
6. Persist `agent_turns.model_choice` to preserve Automatic and fallback attribution across setting changes.
7. Agent Channel owns both steer routes. Chat owns queue transitions, removal and reordering.
8. Presence writes the shared cell capability record. Chat reads it through the shared helper.
9. The queue view includes live rows and changes from the past seven days. Historical messages keep their marks.
10. `shown_after_seq` records display order at dispatch. A waiting message sorts after the live answer.
11. Reference rows bind the author and cascade from the message. A deleted target becomes unavailable.
12. An unsupported destination is a 400. Unreadable or nonexistent targets give the same 403.
13. Use `cachedInputTokens` consistently with usage records.
14. Reserve one additional platform tool for context reads, bringing this base to 38 reserved and 90 catalog slots.
15. The three effort values travel in a per-dispatch option. Only the model uses the session patch.
16. Add a single ADR row to `AGENTS.md` and reflow existing prose to stay under the line budget.
17. Stale queued actions return 409 `not_queued`. Removal and reordering use the queue error sentence.

## Rejected options

A cell-local backlog cannot refresh permissions or reorder the shared transcript. Letting a declined steer
run as an OpenClaw follow-up would bypass the API queue and its accounting. A model-selected router would
add cost to every decision. Copying source text into the prompt would defeat revocation. An arbitrary URL
or accelerator from the renderer would give it authority intended for desktop main.

## Consequences

The pinned OpenClaw 2026.9.7-slim cell passed steps a, b and s with the local fake model, plus Stop.
The added message joined one active turn with a single usage record. A late attempt returned `not_queued`
because the API had already dispatched it once. Stop produced no subsequent reply. Set
`STEER_SUPPORTED = true` for this build. Repeat the admission and cancellation proof when the upstream
queue behavior changes. The [proof record](../../.planning/phases/07.33-chat-ergonomics/07.33-32-SUMMARY.md)
identifies the two local images and the exact checks.

When integrating 07.28, preserve both tool reservations and lower the shared catalog ceiling accordingly
(39 reserved and 89 catalog slots if that phase adds one). Reconcile the migration predecessor with 07.30
on the combined branch. Relative cost is an estimate and can lag recent activity. Context reads cannot
recall information already returned while it was authorized. System-wide shortcuts depend on OS permissions
and conflicts. See the [review](../../.planning/phases/07.33-chat-ergonomics/07.33-REVIEW.md) and
[remaining checks](../../.planning/phases/07.33-chat-ergonomics/deferred-items.md).
