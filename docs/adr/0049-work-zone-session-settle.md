# ADR-0049: Work Zone sessions are settled by people or by the session's own agent

## Status

Status: Accepted. **Date:** 2026-12-01. **Deciders:** Víctor Ruiz (Autofy Labs). Requested by the owner on 2026-12-01
("las sesiones de WorkZone … no se puede hacer settle manual o auto por la misma IA. Quiero que el usuario pueda hacer
settle de la sesión haciendo clic derecho sobre ella o en la lista de sesiones con los tres puntos, o incluso que la
propia IA pueda hacer settle de la sesión cuando el trabajo esté acabado […]; que funcione como el set name (rename) de
la sesión") and decided under the owner's standing autonomy grant: decisions D-01 … D-10 in
`.planning/phases/07.13.1.1.2-settle-work-zone-sessions-from-the-list-the-header-and-by-the-se/07.13.1.1.2-CONTEXT.md`.
First shipped in v0.5.5.

**Extends, without editing them:** [ADR-0047](0047-work-zone-session-ownership-and-agent-rename.md) (the `ocw_session`
tool) and the 07.10 sidebar's activity rule (see [Extends, without editing](#extends-without-editing)).
**Supersedes:** none.

**Builds on:** [ADR-0030](0030-shared-work-zone-projects-and-session-visibility.md) (one audience per session, decided
by the resolver), [ADR-0031](0031-work-zone-sidebar-and-per-viewer-session-fields.md) (the sidebar, Needs you and
Settled; per-viewer fields only on per-viewer surfaces), [ADR-0035](0035-work-zone-local-browser.md) (the on-device tool
bridge) and ADR-0047 (manual rename, the `ocw_session` server, its relay and its decision over the Device Link).

## Context

- **Settled was only a clock.** The sidebar's Settled section (07.10-04, `isActiveSession` in
  `apps/web/components/work-zone/sidebar/model.ts`) held every session that was not provisioning, running, waiting for
  approval, host offline, with pending approvals or queued prompts, or `idle` and touched in the last 24 h. A finished
  session stayed in the active list for a day, for everyone, and nobody could move it on purpose.
- **Archive is heavier.** `POST /work-sessions/:id/archive` stops the runtime, cancels the queue and makes the session
  read-only for good. People want "this work is done, get it out of the active list" without losing the session.
- **The agent already renames.** ADR-0047 gave the session's agent an `ocw_session` server with one tool, `rename`,
  decided by the API. The owner asked for the same shape: "when this is true, settle the session".

## Decision

### 1. One shared state (D-01)

`work_sessions.settled_at timestamptz null` (additive migration `20261201161257_session_settled`) and `settledAt` on
the `WorkSession` DTO, read as a string like `taintedAt`. It is **viewer-neutral**, like the title: one value for every
viewer, carried on `ws:` and on every list, detail and `user:` frame. It is not a per-viewer field and needs no
per-viewer surface.

`applySettled` (`apps/api/src/modules/work-session/settle.ts`) is the one writer for people and the agent: one
conditional UPDATE of `settled_at` **and `updated_at`** on the locked session. Moving `updated_at` sorts a freshly
settled session first in Settled, and keeps a session moved back to active in the active list for the 24 h idle window
instead of dropping it straight back into Settled by age. A session already in the requested state writes nothing,
audits nothing and emits nothing.

### 2. Settle is not Archive

| | Settle | Archive (unchanged) |
| --- | --- | --- |
| Running turn | keeps running; the session shows Settled once it ends | stopped (`session.stop`) |
| Queued prompts | kept; a queued prompt that starts reopens the session | cancelled |
| The session | fully usable: prompt, approve, rename, assign | read-only |
| Status | unchanged | `archived` |
| Who | `work_session.configure` (the rename's grain), or the session's agent for an author who has it | `work_session.archive` |
| Undone by | Move back to active, or a new prompt once it is dispatched | not undone |

### 3. The sidebar rule (D-02)

`isActiveSession` now reads: **work in progress wins** (`hasWorkInProgress`: provisioning, running, waiting for
approval, pending approvals or queued prompts), then **a settled session is not active** (a host-offline one included),
then the 07.10 rule for unsettled sessions (host offline, or idle and touched within 24 h). A settled session never asks
for the viewer's turn in Needs you; an approval waiting on the viewer is work in progress and still shows. Settled
keeps its 07.10 place and scope (a collapsed section at the end, ADR-0031).

### 4. Reopen (D-03)

`settled_at` is cleared by new work at one point, under the session lock, with no audit (the prompt is already
audited): `tryDispatch` (`service.ts`) when a queued prompt is dispatched **for the first time** (its
`setStatus("running")` emits the session). That covers every person, slash passthrough and bot prompt.

- **Not when a prompt is queued.** A prompt the arbiter then refuses (a bot without a profile, a mode or access lost)
  or that is cancelled while it waits did no work and leaves the settle standing. While it waits, its `queuedCount`
  already shows the session as active in every sidebar (work in progress wins, § 3).
- **Not on a re-dispatch.** A prompt re-queued after it was sent (the 07.18 account failover, a lost runtime, a device
  that never started it) is the same work: its re-dispatch never clears a settle made since, by its own turn's agent or
  by a person while it ran. `work_prompts.permission_mode` is the marker: written only at dispatch, kept by every
  requeue.

Never on the device's `prompt.started`: a turn's own settle always follows its dispatch, so a late event must not undo
it. A turn that settles its session leaves it settled when the turn ends; the next prompt brings it back. Move back to
active is the other way, and the only one that is audited.

### 5. People settle and move back (D-04, D-05)

- **Routes.** `POST /api/v1/work-sessions/:id/settle` and `/unsettle`, through the route family's `lockedFor(…,
  "work_session.configure")`: 404 outside the session's audience or organization, 409 `session_archived` on an archived
  session and 409 `session_ended` on a failed or completed one (it sits in Settled either way), idempotent (a second
  settle is 200 with no write and no audit). Allowed while a turn runs. Each answers the
  session; audit `work_session.settled { by: "user" }` / `work_session.unsettled { by: "user" }`; the session goes to
  `ws:` and its readers.
- **One shared menu** (`apps/web/components/work-zone/session-actions/`): a pure model (`sessionMenu`) feeds the
  session header's ⋯ and every session row of the sidebar (active rows, Needs you, Settled, search results) and of
  Sessions by person. On a row, **right-click** opens it at the pointer (a Base UI context menu); the **⋯** opens it too,
  shown on hover and focus with a fine pointer and always shown as a 44 px target with a coarse one; **Shift+F10** or
  the menu key on a focused row opens it (the browser's own follow-up `contextmenu` is suppressed). The ⋯ is not an
  arrow-key stop; Tab reaches it. Items, each only when allowed: Rename…, Assign to me… (or its one-line reason),
  **Settle** / **Move back to active**, Archive (last, after a separator). Move back to active is offered only where
  clearing `settled_at` moves the row back (never on a failed or completed session). Archive asks first, in one small
  confirm for the header and every row ("Archive this session?", the session named, "This can't be undone.", a
  destructive Archive session, focus on Cancel, 44 px targets on phones). Toasts: "Session settled" /
  "Session moved back to active". Settle is offered only on a session the sidebar shows as active (an idle session
  older than 24 h already sits in Settled). The header's ⋯ is disabled, not hidden, when it has nothing to offer.
- **Per-viewer rights.** Settle and Move back to active reuse `canRename` (the same `work_session.configure` decision);
  the new `canArchive` (`work_session.archive`) is a per-viewer field like `canRename`: on the list, the detail and
  `user:` frames, in `PER_VIEWER_KEYS`, never on `ws:` (ADR-0031). The client decides nothing; the routes decide again.

### 6. The agent's `settle` (D-06, D-07)

`ocw_session` gets a second tool, `settle`, with no argument (`SessionSettleInput = z.strictObject({})`):

- **Grant.** `sessionTools.settle` is decided at send time and added only to the sent copy of `session.start` /
  `prompt` (`prepareSessionTools`): true when the frame's author (the session's owner for a start, the prompt's author
  for a prompt; a bot's prompt is decided on the person it speaks for) may `work_session.read` and
  `work_session.configure` the session (`authorMaySettle`). It does not depend on Full access. The device reads it
  tolerantly (`z.boolean().catch(false)`): missing or unreadable means no settle.
- **Offered and allowed.** The device lists the tool while the latest grant says `settle: true`
  (`SessionToolsHandle.tools()`); whether a call is allowed follows the **in-flight turn's** grant. Claude Code's
  in-process server re-registers between turns when the set changes. **Codex fixes its tool list at app-server start**
  (the `session-mcp` shim registers what the daemon lists then); a stale `settle` in a turn whose grant lacks it is
  refused by the relay.
- **Device pre-checks**, before any frame: offered and a body of exactly `{}`, else `not_available`; a turn in flight,
  else `no_turn`; the turn's grant carries `settle`, else `not_available`. Then `session.settle { requestId, sessionId,
  promptId }`; the device waits `SESSION_RENAME_TIMEOUT_MS` (5 s) and drops any answer whose type does not match its
  request. **One accepted settle per turn reaches the API**: after it, later calls in the same turn answer the settled
  sentence with no frame, and calls made while it waits share its answer, so an agent looping on the tool costs no
  Device Link frame and no session lock per call (as rename's once per turn). A refused or unanswered settle may be
  tried again; the next turn asks the API again.
- **The API decides** (`createSessionSettleHandler`), in the device's tenant under the session lock, in order: the
  session runs on this device (`not_available`); it is active and `promptId` is a uuid (`no_turn`); that prompt is in
  flight (`no_turn`); its author still reads and may configure the session, decided again now (`not_available`); the
  frame is within `SESSION_RENAME_DECIDE_WITHIN_MS` of its arrival (`not_available`). Then `applySettled` with the device
  as actor: audit `work_session.settled { by: "agent", promptId }` with the prompt's author as user and its agent when a
  bot wrote it. Already settled answers `ok: true` with no second audit. The answer `session.settle.result { requestId,
  result: { ok: true } | { ok: false, reason: "no_turn" | "not_available" } }` goes on the requesting socket only, after
  the transaction; an error answers `not_available` and is logged with ids only.
- **Only when a person asked.** The tool's description says: mark this session settled only when a person asked you to,
  now or once a condition they stated is met, and that condition is met; never on your own judgement; it does not stop
  the session or your turn; a new prompt reopens it.
- **Fixed sentences only.** "Marked the session settled. It moves to Settled when this turn ends.", "The session can be
  settled only during one of its turns." and "Settling the session is not available right now."
  (`SESSION_SETTLED_TEXT`, `SESSION_SETTLE_REFUSAL_TEXT`); the result frame carries no text. The timeline shows
  `ocw_session_settle`, "Settling the session" on start and the sentence on completion.

### 7. No new trust surface (D-08)

The same bridge as rename: Claude's in-process SDK server (a foreign `ocw_session` is denied in every mode, with the
settle sentence), Codex's stdio shim with its per-session token file and the daemon's 0600 control socket; no listening
port; strict input; a per-call timeout; no host path in any field; logs carry ids and codes only. The API decides every
call as it decides a rename, on facts it holds.

### 8. Compatibility, no protocol version bump

- **An older API** never sends `settle`, so this daemon offers rename only.
- **An older daemon with this API** strips the grant's `settle` key, never offers the tool and never sends
  `session.settle`; people still settle from the web.
- **Older web clients** ignore `settledAt` and `canArchive` (optional DTO fields) and keep the 07.10 rule.
- One additive migration; N-1 inserts keep working (`upgrade.int.test.ts`).

## Extends, without editing

| Clause (verbatim) | Where | What now applies | What stays |
| --- | --- | --- | --- |
| "the on-device `ocw_session` server beside `ocw_browser` offers only `rename`" | AGENTS.md "Runtime adapters" row citing ADR-0047; ADR-0047 § 6 "one MCP server `ocw_session` with one tool, `rename`" | The server offers `rename` and, per the grant, `settle`, decided by the API over `session.settle` (§ 6). The AGENTS.md row is updated in place. | Everything about `rename`, the transports, provenance checks and naming rules. |
| "Idle sessions touched within this window stay active (D-17); older ones settle." | 07.10-04, `isActiveSession` | A settled session is not active unless work is in progress, host offline included (§ 3). | The 24 h rule for unsettled sessions; Settled's place and scope (ADR-0031). |

## Consequences

### Positive

- People settle a finished session for everyone in one click and bring it back the same way; the agent can do it when
  asked ("when the tests pass, settle this session").
- Settle and Archive are clearly separate: settling never loses work.
- One menu serves every session row and the header, with right-click, ⋯, keyboard and touch.

### Limits

- **A prompt-injected settle is accepted.** Content the agent reads (a file, a web page, a tool's output) could make it
  call `settle` without a person's request. The impact is low: it only moves the row to Settled, never stops, cancels,
  archives or hides anything, the session stays usable, any new prompt reopens it, every settle is audited with the
  turn, and the tool is offered only for an author who could settle by hand.
- **Codex sees a change in who may settle at its next app-server start**; until then the relay refuses a stale call.
- **Settle is never automatic** without a person's request.

### Deferred

Auto-settle rules without a person's request; bulk settle; settling bot-started sessions from the bot's own
`ocw_work_session_*` tools (bots already stop their sessions).

AGENTS.md's "Shared Work Zone projects" and "Runtime adapters" rows cite this record.

### Validation

By plan: 01 the contracts (`work-session.test.ts`, `work-session-tools.test.ts`) and the migration on real PostgreSQL
(`session-settled-schema.int.test.ts`, `upgrade.int.test.ts`); 02 the routes, reopen, the grant and `canArchive`
(`settle.int.test.ts`, `session-tools.int.test.ts`, `viewer-fields.int.test.ts`, `images-dispatch.int.test.ts`) and the
agent's decision order, cross-device and cross-organization cases (`settle-agent.int.test.ts`); 03 the relay, the
Claude server and the Codex shim on synthetic fixtures (`session-tools/*.test.ts`, the daemon's "07.13.1.1.2 settle"
cases, `claude-code-2.1.332.session-settle.synthetic.sdk.jsonl`, `codex-0.172.0.session-settle.synthetic.rpc.jsonl`);
04 and 05 the menu model, the sidebar rule, the rows and the keyboard order (`session-actions.test.tsx`,
`sidebar/model.test.ts`, the rows, Needs you, search and people tests); and the CI-only e2e
`work-zone-session-settle.spec.ts` (right-click › Settle moves the row to Settled for two viewers live, ⋯ › Move back
to active, the 44 px ⋯ on a phone, Shift+F10, the fake runtime's `session settle {}` and the next prompt's reopen, axe)
with review screenshots `07131112-*` at 390 and 1440 px in both themes. No test uses a real login, the real `~/.ocw` or
a metered API. A real Claude Code and Codex settle on request and an older runtime left at 0.5.4 are the owner's UAT
(`07.13.1.1.2-VALIDATION.md`).
