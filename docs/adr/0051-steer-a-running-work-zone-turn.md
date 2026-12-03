# ADR-0051: Steer a running Work Zone turn with a queued prompt

## Status

Status: Accepted. **Date:** 2026-12-03. **Deciders:** Víctor Ruiz (Autofy Labs). Requested by the owner on 2026-12-03
("cuando una IA del Workzone está trabajando y tú mandas algo y se queda en cola, debería añadir el botón de steer para
mandarlo y dirigir a la IA. Busca cómo lo hace T3 Code.") and decided under the owner's standing autonomy grant:
decisions D-01 … D-10 in
`.planning/phases/07.13.1.1.4-steer-a-running-work-zone-turn-with-a-queued-prompt/07.13.1.1.4-CONTEXT.md`. First
shipped in v0.5.7.

**Extends, without editing them:** [ADR-0013](0013-work-zone-session-settings-protocol.md) (one prompt per turn, now
with input added to a live turn), [ADR-0019](0019-multiplayer-ai-chats.md) (who pays) and
[ADR-0049](0049-work-zone-session-settle.md) (reopen on a prompt's first dispatch). See
[Extends, without editing](#extends-without-editing).
**Supersedes:** none.

**Builds on:** ADR-0013 (the session protocol: settings between turns, one execution authority),
ADR-0019 (the asker pays; one generation at a time), [ADR-0044](0044-subscription-account-pool.md) (the pool account a
session's turn runs on), [ADR-0045](0045-work-zone-prompt-files.md) (prompt files copied into the tree before a turn),
ADR-0049 § 4 (a settled session reopens on a prompt's first dispatch).

## Context

- **The shared queue ran one prompt per turn.** While an agent worked, every new prompt waited in the queue
  (`tryDispatch` in `apps/api/src/modules/work-session/service.ts` dispatches only when the session is idle). The
  composer said "Queue" and "Will run after the current turn". A person who saw the agent going the wrong way could
  only wait, or stop the turn and lose its work.
- **The pieces existed, unused.** `PromptPayload.delivery: "queue" | "steer"` was in the device link
  (`packages/contracts/src/device-link.ts`); the daemon steered when `delivery === "steer"`; the Codex adapter had a
  `steer()` (it did not catch a `turn/steer` error, so a lost race failed the prompt); the Claude Code adapter said
  `supportsSteer: false` although it keeps a persistent streaming input. The API never set `delivery`.
- **The arbiter assumed one prompt in flight.** `prompt.completed` re-ran `tryDispatch` only while the session was
  `running`: a second prompt joined to the same turn and ending after it would have stalled the queue.
- **The PRD asks for it.** Multiplayer prompting lists Steer ("Modify the direction of the current turn when the
  runtime allows it", PRD § 26), a STEER permission and the event `execution.steered`.
- **The reference.** T3 Code (v0.1.13) gives every queued message "Send now" (tooltip "Send into the current turn
  (⌘⇧Enter)"); Codex goes through `turn/steer { threadId, input, expectedTurnId }`; Claude Code gets an
  `SDKUserMessage` with `priority: "next"` and a `uuid` pushed into the live query, never `"now"`; a message the turn
  did not take is re-sent as the next turn.
- **What the runtimes do (verified in source).** Codex app-server (since CLI 0.99; our 0.172.0 types have
  `TurnSteerParams { threadId, clientUserMessageId?, input, expectedTurnId }`) answers "no active turn to steer", an
  expected-turn mismatch, or `activeTurnNotSteerable` for a review or compact turn; a steer appears as a user message
  inside the same turn. Claude Agent SDK 0.3.282: `SDKUserMessage.priority?: 'now' | 'next' | 'later'` and `uuid?`;
  a message sent mid-turn is folded in at the next tool-call boundary and the turn's `result` lists it in
  `user_message_uuids`; during a text-only reply it waits for the turn's end and runs as its own turn
  (`queued_turn_count` says how many sends the CLI still holds, 0 = none).

## Decision

### 1. The route (D-01)

`POST /api/v1/work-sessions/:id/prompts/:pid/steer` (`apps/api/src/modules/work-session/steer.ts`,
`registerSteerRoutes` and `steerQueuedPrompt`), under the session lock, answers 200 with the `WorkPrompt`.

- **Decided with `work_session.prompt`, the queue's own rule.** Whoever may prompt the session may edit, reorder,
  remove or steer its queued prompts; a steer only changes when a queued prompt runs. A reader without it gets 403; a
  session outside the caller's audience or organization is 404 ("Work session not found"); a prompt of another session
  is 404 ("Prompt not found"). No separate STEER permission in this phase (Deferred).
- **Checks, in order, one refusal per call** (cheapest and most stable first). Each is a 409 with the
  `SteerRefusal` code and its fixed `STEER_REFUSAL_TEXT` sentence (`packages/contracts/src/work-steer.ts`); the prompt
  stays `queued`, nothing is written or audited and the device gets no command:
  1. `prompt_not_queued`: the prompt is not `queued` (already steered, running or ended).
  2. `bot_prompt`: a bot authored it; it waits for its own turn.
  3. `has_files`: it carries any attachment, images included ("Files wait for the next turn"; a running turn owns the
     tree, principle 4, and files are copied in only before a turn, ADR-0045).
  4. `not_running`: the session is not `running` or `waiting_approval`, or no prompt is in flight to join.
  5. `steer_unsupported`: the session device's stored entry for the session's runtime lacks `steer` (§ 2).
  6. `author_not_allowed`: the per-author decision below refuses. The route only answers: it writes no
     `work_prompt.refused` and leaves the prompt to be decided again at its own turn, exactly as before.
  7. `account_unavailable` (review WR-06): the arbiter's own account check (`ensureAccount`) would move the session
     to another pool account, or finds none, so the steer would ride an account the next turn will not use. The
     refusal rolls back what the check wrote; the arbiter switches at the next turn as before.
- **The per-author decision is one method.** `WorkSessionService.authorTurn(tx, s, p, policy?)` (the bot layer and
  taint, the author's live access and mode cap through `loadControlsContext`, `highestAvailableMode`, the turn's mode)
  is used by both `tryDispatch` and the steer route, so a steer never runs on rights the arbiter would refuse.
  `tryDispatch` refuses and audits exactly as before.
- **The steer.** One conditional update moves the prompt from `queued` to `dispatched` (`dispatchedAt` now,
  `permissionMode` = the decided mode, `steeredInto` = the joined prompt: the in-flight prompt with `steered_into`
  null, oldest `dispatched_at`, `dispatched` or `running`); no row means `prompt_not_queued`. A first dispatch reopens
  a settled session like any other (ADR-0049 § 4). The device gets one `prompt` command
  `{ promptId, text, permissionMode, delivery: "steer" }`, never with files, images or a pool `account` (the running
  turn already has one).
- **Audit** `work_prompt.steered { promptId, intoPromptId, authorId, requestedMode, effectiveMode, capped,
  fullAccess? }`, the caller as actor, the device and session on the row; never the prompt text. The mode flags are
  `work_prompt.dispatched`'s, because a steer that cannot join runs as its own turn in that mode; when it does
  (`prompt.started` clears `steered_into`), the API also writes `work_prompt.dispatched { …, steered: true }`, so
  every turn's mode is audited (D-04, review IN-08).

### 2. The capability (D-02)

- **Per runtime, in the hello.** `RuntimeInfo.steer` (`DEVICE_STEER_VERSION = 1`, `packages/contracts/src/device.ts`)
  rides each entry of `hello.runtimes[]` and of every `runtime.maintenance` snapshot, stored in
  `devices.runtime_info`: no new column. The daemon adds it in one place, `detectRuntimes()`
  (`apps/local-runtime/src/daemon.ts`), for every adapter with `capabilities.supportsSteer` and a `steer()` method, so
  the hello and the snapshot always agree.
- **`steerSupported(runtimeInfo, runtime)`** (contracts) answers it; anything that does not parse, a missing entry or
  another version is false. The API uses it for the route and for `WorkSession.steerable` on every session DTO:
  viewer-neutral (no member, no host detail), so it rides every surface, `ws:` included. Whether a viewer may press
  Steer is `work_session.prompt`.
- **Older daemons never get a steer.** A daemon before 0.5.7 announces no `steer`, so the route answers
  `steer_unsupported` and the web hides the button; `delivery: "steer"` is never sent to it.

### 3. The join (D-03)

- **`prompt.steered { promptId, intoPromptId }`** is the PRD's `execution.steered`: a session event the device sends
  when the runtime took the steer into the running turn. Device-written and persisted (not server-only, not
  ephemeral), so the API checks it before storing: both ids UUIDs, and one conditional update to `running` where the
  prompt is of that session, `steered_into` = `intoPromptId` and it is still in flight. On a match it is stored and
  fanned out; anything else (a queued prompt, another target, another session, an ended prompt) is dropped before the
  stream with a warning naming the session and the type only. A device cannot invent a join.
- **One additive column**, `app.work_prompts.steered_into` (uuid, nullable, no default, no FK, no index; migration
  `20261203183531_work_prompt_steered_into`, chained after `20261202162741_work_zone_user_preferences`), surfaced as
  `WorkPrompt.steeredInto`. A column, not derived state: the queue must show "Steering…" after a reload and the
  timeline needs the join. Set with `dispatched` by the route, kept by `prompt.steered`; cleared when the prompt
  starts as its own turn (`prompt.started`) and by every requeue (a daemon restart, a failed or undelivered command,
  the pool's account switch).
- **A steer that cannot join is never lost.** If the turn ended first or the runtime refused it, the device runs it as
  the next normal turn (`prompt.started` … `prompt.completed`), with no error and no `prompt.steered`.
- **A joined steer ends with its turn.** When the joined turn ends, the device sends one `prompt.completed` per joined
  steer with zero usage and the turn's `isError` / `interrupted`, after the turn's own completion.
- **Never taken, never lost; never shown, never hidden** (review WR-01 … WR-03). When the runtime's process ends, the
  device reports nothing for a steer it never took (Claude: not echoed, or kept and not started; Codex: not
  confirmed), and the API puts every `dispatched` prompt with `steered_into` back in the queue at its own place before
  it fails what was in flight, like any prompt sent but never started (07.17.1 PD-27). A steer that ends while still
  `dispatched` (a refused command, a kept steer that never started) loses `steered_into`, so it reads as its own
  failed or cancelled prompt, and its reason reaches `lastError` at once even while the turn runs. When a pool account
  hits its limit mid-turn (ADR-0044), the steers of that turn, joined or not, go back to the queue with it, behind it,
  and re-run on the next account; whatever the device says of them afterwards is moot.
- **Another member's sign-in (LO-04, ADR-0035).** A joined steer emits no `prompt.started`, so the daemon runs the
  browser guard before it hands a steer to the adapter (`BrowserManager.onSteer`): a steer by anyone but the running
  turn's asker makes the turn mixed (no sign-in loads in the rest of it), and a page holding anyone else's sign-in (or
  hand-signed page) is re-sealed and closed before the runtime can read the steer. A sign-in still loading then is
  dropped.
- **Steers are not turns** (review WR-07): "Your turn" (`lastTurns`) and a bot's wake summary (turn count, last
  finished prompt) skip joined steers, so a steer ending after its turn never takes the turn from its author.

### 4. Codex (D-04)

- `turn/steer { threadId, input, expectedTurnId, clientUserMessageId: promptId }` on the running turn
  (`apps/local-runtime/src/codex/codex-runtime.ts`). On success the adapter emits `prompt.steered` (the target captured
  before the request is awaited).
- **The app-server's refusal falls back to `prompt()`** for that prompt: no active turn, an expected-turn mismatch, a
  review or compact turn (`activeTurnNotSteerable`), any JSON-RPC error. The error message is logged redacted, never
  the text. **At most once** (review WR-05): `turn/steer` has no local timeout, because a timed-out steer may already
  be in the turn and re-sending it would run it twice; any failure that is not the app-server's own refusal is logged
  and the prompt is not sent again (the session's end settles it). The steered `userMessage` item (`clientId` = the
  prompt) confirms the join even before the request answers.
- **The pending-request race.** A `turn/completed` can arrive in the same chunk as the `turn/steer` response and run
  first. The adapter records the steer before the request and settles it when the request answers: confirmed after
  the turn ended → `prompt.steered` and its zero-usage completion, exactly once; failed after the turn ended → the
  next turn.
- The existing fallbacks stay: no live turn, a compaction, a slash command, and an author whose cap is below the
  running turn's mode (that steer runs as its own turn in its own mode).

### 5. Claude Code (D-05)

- **`supportsSteer: true`.** `steer()` pushes an `SDKUserMessage` into the session's live streaming input with
  `priority: "next"` and `uuid` = promptId (`apps/local-runtime/src/claude/claude-runtime.ts`). Every message the
  adapter sends carries `uuid` = promptId when the id is a UUID (the API's always are), so results name the sends
  they consumed; only steers carry `priority`.
- **Never `"now"`.** `"now"` cancels in-flight tool calls: a person's steer would abort work the agent (or another
  member) started, including a command half run on the working tree. `"next"` waits for the next tool-call boundary,
  which is what "steer" means here. A future change to `"now"` needs a new ADR.
- **Joined by the echo.** An assistant or result message of the running turn whose `user_message_uuids` (else
  `user_message_uuid`) lists the steer marks it joined and emits `prompt.steered`, once.
- **Not echoed: the CLI is asked, once** (review CR-02). A steer the turn's result does not echo was not folded in (a
  text-only reply takes no input until it ends). `queued_turn_count` is a snapshot taken when the result was produced,
  never proof that a send was dropped, so the adapter asks the CLI by uuid with `cancel_async_message` (sdk.d.ts
  3865-3871; `Query.cancelAsyncMessage` in the pinned 0.3.282 runtime, untyped there): **withdrawn** → it can never
  run, so it goes back to the head of the adapter's queue and runs as a normal turn through `dispatch`; **the CLI has
  it** (already dequeued), or no answer (an older SDK, an error) → it is the CLI's own next turn and is never sent
  again. At most once, never twice.
- **A turn the CLI starts by itself is set up like any turn** (review CR-03). Its `prompt.started` waits for its first
  SDK message; then `syncServers`, the held change and the mode min(configured, the author's cap) are applied as
  `dispatch` applies them. What needs a new process cannot happen inside a running turn: one that would have to leave
  Full access or change account is interrupted and reported ("The steered prompt was stopped …"), never run above
  what `dispatch` allows. To keep that rare, a held settings change withdraws the steers still in the CLI's queue
  (they run as normal turns after it), and a steer while a change or another account is held waits for a normal turn.
- **Bounded** (review WR-04): a kept steer whose turn has not started 30 s after the result ends failed with
  "Claude Code did not start the steered prompt …" (never re-sent). Stop withdraws every steer the CLI has not run
  (ended `cancelled`) and interrupts a kept one as its turn starts.
- **Fallbacks to `prompt()`**: no live turn (not yet pushed, dormant, input closed, a kept steer not yet started),
  prompts already waiting in the adapter, a held settings change or account, images, a slash command (refused as
  `prompt()` refuses it), and an author's cap below the running turn's mode. A Stop ends joined steers `interrupted`.
  After an account limit a withdrawn steer ends failed instead of running on the limited account (the API re-runs it
  with the turn). The process ending fails joined steers; one never taken ends with no event (§ 3).
- **The fake runtime steers too** (`apps/local-runtime/src/fake/fake-runtime.ts`): `prompt.steered` at once while a
  turn runs, one `Steered: <first line>` line per steer in the turn's final answer, zero-usage completions after the
  main one, so the CI e2e can prove the join.

### 6. The arbiter: only the last prompt to end moves the queue (D-06)

A steered prompt ends after or before the turn it joined. One private `afterPromptEnded(tx, s, lastError?)` in
`service.ts` replaces the "running → idle → `tryDispatch`" tails of `prompt.completed`, a failed `prompt` command, the
account-unavailable requeue and an undelivered prompt: while anything is in flight for the session (`hasInFlight`) it
changes nothing; otherwise a `running` or `waiting_approval` session goes idle (with the error, as before) and
`tryDispatch` runs. So the next queued prompt dispatches whichever order the main and the steered prompt end in, and a
failed steer command never idles a session whose turn still runs. `tryDispatch` still requires idle: one execution
authority, one turn at a time on one tree (principle 4).

### 7. Cost and approvals (D-06, D-07)

- **Zero usage, the running turn pays.** A joined steer reports zero usage: its tokens are part of the turn it joined,
  counted once on that turn's account (the session's own login or its pool account, ADR-0044) and asker. The steer's
  author pays nothing extra; this follows ADR-0019's rule that one generation is billed once, to its requester. A steer
  that runs as its own turn is billed like any turn.
- **Approvals are untouched.** A steer never resolves, declines or bypasses a pending approval; the session stays
  `waiting_approval` and the steered message waits for the next tool boundary like any other input. Steering is also
  allowed while a turn waits on an approval (the turn is still in flight).

### 8. The web (D-08)

- **Steer on a queued prompt** (`queue-panel.tsx`, availability in the pure `steerAvailability`): an icon (lucide
  `CornerDownRight`) and the label **Steer**, tooltip "Send into the current turn · ⌘⇧Enter" (Ctrl+Shift+Enter off
  Apple), shown only when the viewer may prompt, `session.steerable` is true, the session is running or waiting for
  approval and a person wrote the prompt. A prompt with files shows "Files wait for the next turn" instead.
- **"Steering…"** while the prompt is `dispatched` with `steeredInto`: it keeps its place in the queue with no
  actions. Once joined (`running` with `steeredInto`) it leaves the queue and appears inside the running turn's
  timeline, attributed to its author with a **Steered** mark; "Running now" stays the turn's own prompt.
- **The composer** keeps **Queue** (Enter) as the default while a turn runs and adds **Steer** beside it and
  ⌘/Ctrl+Shift+Enter: it queues, then steers, two calls, so the shared queue stays the single entry. Disabled with
  "Files wait for the next turn" while the tray holds files. `not_running` and `prompt_not_queued` from the steer step
  are silent (the prompt simply runs next); any other refusal toasts the API's sentence; no success toast.
- **The timeline**: `prompt.steered` puts the prompt inside the turn it joined, never a new turn (outside the loaded
  window it stays loose, never in another open turn); its zero-usage completion adds no "Turn finished" line; a
  steering prompt is never shown as a pending bubble; a steer that ended with neither `prompt.steered` nor
  `prompt.started` shows its own bubble and turn line. The Queue's Steer keeps the same races silent as the composer;
  ⌘/Ctrl+Shift+Enter with files in the tray shows the files note.
- 44 px targets below 1024 px for the new controls, axe clean in both themes, no sideways scroll at 390 px.

### 9. Compatibility

- **One additive column**; N-1 code never reads it (`upgrade.int.test.ts`).
- **An older API** sends no `steerable`: the web shows no Steer. A web without this release ignores `steeredInto` and
  `prompt.steered` (unknown fields and events).
- **An older daemon** announces no `steer`: the route answers `steer_unsupported` and the button stays hidden for its
  sessions. Devices steer from Local Runtime 0.5.7; `PromptPayload.delivery` already existed, so the device link's
  shape is unchanged and no protocol version is bumped.

## Extends, without editing

| Clause (verbatim) | Where | What now applies | What stays |
| --- | --- | --- | --- |
| "The adapter applies settings **between turns**; a change during a running turn is held and applied before the next prompt" | ADR-0013 § 1 | A steered prompt adds input to the running turn and runs in that turn's settings; its own mode only decides whether it may join (an author capped below the turn's mode runs as their own turn) (§§ 4, 5). | Settings still change only between turns; one execution authority per tree. |
| "A generation's requester is the author of the earliest unanswered addressed message it answers; […] usage, daily caps and the concurrency cap count against them." | ADR-0019 § 5 (AI chats) | Work Zone analogue: a joined steer is part of the running turn's generation, billed once to that turn's account and asker; the steer reports zero usage (§ 7). | Each turn is billed once; a steer run as its own turn is billed like any turn. |
| "`tryDispatch` (`service.ts`) when a queued prompt is dispatched **for the first time**" | ADR-0049 § 4 | The steer route's dispatch is a first dispatch too and reopens a settled session (§ 1). | No reopen on queueing, a re-dispatch or a device event. |

## Consequences

### Positive

- A person can redirect a working agent without stopping it and losing its work; the agent reads the message at its
  next step (Codex at once, Claude Code at its next tool call).
- Nothing is lost: a steer that cannot join runs as the next turn.
- One rule decides who may steer (the queue's), one method decides the author (`authorTurn`), and a device cannot forge
  a join.
- The queue never stalls, whichever prompt of a turn ends last.

### Limits

- **A steer belongs to the turn it joined.** If that turn is interrupted (Stop) or fails, the joined steer ends with it
  (cancelled or failed) and is not repeated; if it is re-run on another pool account after a limit (ADR-0044), its
  steers re-run behind it as turns of their own.
- **At most once over at least once.** A Claude Code steer the CLI kept but never started, and a Codex steer whose
  request failed without a refusal, are not sent again: the person sees it failed and may send it again.
- **Files and bots cannot steer.** Prompts with attachments (images included) and bots' prompts wait for their own
  turn.
- **Claude Code takes a steer only at a tool boundary.** During a text-only reply a steer waits for the reply to
  end and then runs as its own turn.
- **Steering never answers an approval**; the agent still waits for it.
- **Devices need Local Runtime 0.5.7**; until they update, their sessions show no Steer.

### Deferred

Steer as the composer's default (T3 Code's `followUpBehavior: "steer"`) as a per-user setting; a separate STEER
permission (PRD); bots steering their own sessions; steering with files.

### Validation

By plan: 01 the contracts (`work-steer.test.ts`, `work-session.test.ts`, the capability and the event); 02 the column
and its N-1 safety on real PostgreSQL (`prompt-steered-into-schema.int.test.ts`, `upgrade.int.test.ts`) and the route
(`steer.int.test.ts`: the tracer, every refusal code and sentence with the prompt left queued and unaudited, 403
without `work_session.prompt`, 404 outside the audience and across organizations, the older-daemon refusal, both
D-06 orders, the own-turn and failed-steer cases, forged joins dropped, requeues clearing `steered_into`, approvals
untouched), with the turn-mode, account-switch, images, prompt-files, bot-dispatch and settle suites as the regression
guard; 03 the daemon's capability (`daemon.test.ts`) and offline adapter tests with synthetic fixtures
(`codex-0.172.0.steer.synthetic.rpc.jsonl`: the join, the three error shapes, the race;
`claude-code-2.1.332.steer.synthetic.sdk.jsonl` and `…steer-own-turn.synthetic.sdk.jsonl`: the echo, the own turn,
the re-send) and the fake runtime's steer; 04 web unit tests (`steer.test.ts`, `event-stream.test.ts`) and the CI-only
e2e `e2e/tests/work-zone-steer.spec.ts` (a prompt queued while the fake runtime holds a turn → Steer → "Steering…" →
it joins the running turn → the answer lists it → the prompt behind it runs) with review screenshots `07131114-*` at
390 and 1440 px in both themes; 05 these notes and the runtime at 0.5.7 (`bundle.test.ts`,
`check-runtime-version.mjs`). No test uses a real login, the real `~/.ocw` or a metered API. The owner's UAT confirms
steering on real Claude Code and Codex sessions. The code review fixes (`07.13.1.1.4-REVIEW.md`, Fixes) add: the
daemon-level LO-04 test (`daemon.test.ts`, a sign-in loaded through the real `prompt` path) and the manager's
`onSteer` tests; Claude adapter tests for the cancel answer (withdrawn, kept, unknown), held settings, the Full access
refusal, the 30 s bound, Stop and an account limit; Codex tests for the absent timeout and the item confirmation; API
tests for the requeue on a session's end and on an account limit, `account_unavailable`, the cleared `steered_into`,
the immediate `lastError`, the audit flags and "Your turn" / the wake summary; web tests for the unjoined bubble and
the loose steer. The Claude fixtures stay synthetic (derived from sdk.d.ts); a recorded 2.1.332 run is deferred to the
owner's UAT.
