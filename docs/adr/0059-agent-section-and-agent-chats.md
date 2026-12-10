# ADR-0059: Agent section and agent chats: several private chats per personal agent, a chat the agent opens, origin per turn, and a Stop the platform enforces

## Status

Status: Accepted. **Date:** 2026-12-10. **Deciders:** Víctor Ruiz (Autofy Labs). Requested by the owner on 2026-12-07
and 2026-12-09 (items A1, A2, A3, A5, A6, A9, A12 and B2 of the "Agentes OCW" research report, wave 1, group 1) and
decided under the owner's standing autonomy grant ("ponte a programar hasta que esté todo, quiero la más alta
calidad"); the owner reviews the group before it merges ("cuando acabes cada grupo me gustaría parar y poder
revisarlo"). The decisions are D-01 … D-19 in `.planning/phases/07.23-agent-section/07.23-CONTEXT.md` (D-12 … D-19
resolved after the research), the UI contract `07.23-UI-SPEC.md` (its own decisions U-1 … U-10) and the research's
assumptions A1 … A9 (`07.23-RESEARCH.md`). Recorded at the phase gate (plan 07.23-36) from what the thirty-five earlier
plans built; every name below is fictional.

**Supersedes, without editing it:** [ADR-0027](0027-agent-to-agent-consultations.md)'s note that "there is no in-flight
abort" (§ Consequences: "Stop prevents new consults and return turns, but a model call already running in the cell
finishes") and the matching deferred item "aborting a turn already running in the cell (`agent.turn.cancel.v1`)" —
only that note and that item. A running bot turn can now be stopped and the cell aborts its OpenClaw run (§ 5). The
rest of ADR-0027 stands exactly as written: a chain's Stop (`POST /agent-chains/:id/cancel`) is unchanged, and
stopping a consulted bot's own in-flight turn stays deferred (E9, § Known limits). No accepted ADR is edited.

**Builds on:**

- [ADR-0017](0017-sign-in-with-chatgpt-per-member.md) / [ADR-0018](0018-ai-chat-run-loop-and-model-gateway.md): the pay rule (the asker
  pays, never a pooled plan) and the model gateway; an agent chat's automatic title is one gateway call billed to the
  owner.
- [ADR-0019](0019-multiplayer-ai-chats.md): why personal agents stay out of multiplayer AI chats; agent chats are a
  separate, two-member kind, never a shared AI chat.
- [ADR-0020](0020-agent-personas-and-agent-cards.md) / [ADR-0027](0027-agent-to-agent-consultations.md): agents act only
  through the Agent Channel API; consult chains, whose root turn Stop now cancels.
- [ADR-0028](0028-automations-and-job-scheduler.md) / [ADR-0039](0039-automation-fan-out-and-team-mentions.md): automations run
  as their creator; `ocw_conversation_open` stays the team bots' fan-out tool, unchanged.
- [ADR-0042](0042-long-running-bot-tasks.md): long tasks and their Stop; one active task per conversation, so now one per agent
  chat.
- [ADR-0010](0010-personal-bots-capability-model-and-tool-gate.md) / [ADR-0029](0029-bot-sandboxes-plugins-and-live-browser.md): the tool catalogue and its
  platform reserve; `ocw_chat_open` is one more `ocw_*` tool decided by the API.

## Context

Before this phase a member's personal agent lived in one flat 1:1 DM (`conversations.kind = 'dm'`). Everything the agent
did for them (scheduled runs, long tasks, Work Zone wake-ups) landed in that one stream, so separate jobs mixed, one
DM carried only one long task and nothing kept topics apart. The agent could not start a conversation of its own
(`ocw_conversation_open` serves team fan-out into channels only). The DM sat in the Chat sidebar next to people, the only
side panel was a channel's thread panel, bot turns recorded their trigger only indirectly, and an ordinary bot turn could
not be stopped: the cell had no in-flight abort and only long tasks had Stop.

The owner's goal: a member clicks **Agent**, lands in their personal agent's workspace (several agents with colours,
chats grouped by date, pinned chats, search), keeps one chat per topic, lets the agent open a titled chat when it brings
something new, keeps a chat beside any page, sees where an unrequested bot message came from, and stops a running turn
for real.

## Decision

### 1. The `agent_chat` kind (D-02, D-16)

- **A new conversation kind `agent_chat`:** many per (personal agent, owner), each its own OpenClaw session (its own
  context), all sharing the agent's personal memory, tools, connectors and limits. Exactly two members, the owner and the
  agent. A table `app.agent_chats` keyed by `conversation_id` (agent, owner, title, `title_source`, emoji, origin,
  `tainted`, `archived_at`, `last_activity_at`) holds the list facts; migration `20261209173342_agent_section` is
  additive.
- **The DM stays `kind = 'dm'`.** It is not migrated: the migration backfills one `agent_chats` row per personal agent's
  DM, so it shows as the agent's first chat with all its history; nothing about the DM row, its messages or its
  automations changes.
- **Private by the database too.** RLS on `agent_chats` is owner-only (RESTRICTIVE, plus tenant isolation); two
  `SECURITY DEFINER` guards keep an agent chat at exactly its owner and agent as members and make a chat row name a live
  personal agent of its owner and an `agent_chat` conversation (or exactly that owner's DM), with immutable identity
  columns. Admins get no new read path. The agent reads and writes only through the Agent Channel API.
- **Delivered like the DM.** A person's message in an agent chat goes through the same delivery, `turnPolicy`, pay rule
  and taint rules as a DM message, with the chat's id as the conversation. Long tasks, Work Zone sessions and wakes,
  memory, cards, files, approvals, connectors and the sandbox and browser behave there exactly as in the owner's DM
  ("alone" decisions included).
- **One set of kind predicates.** `@ocw/contracts` `conversation-kinds.ts` holds one exhaustive traits map
  (`isDirectKind`, `isFlatKind`, `PRIVATE_BOT_CHAT_KINDS`, typed lists such as `DIRECT_KINDS`, `FLAT_KINDS`); every
  `conversations.kind` switch in the API was swept onto it, and a static guard (`apps/api/src/conversation-kinds.guard.test.ts`)
  fails CI when new API code compares kinds with literals, unless the file uses the predicates or carries a one-line
  allowlist reason. Agent chats are opt-in on notifiable surfaces (inbox, unread, digest), never in the Chat section's
  default kinds, `/dms` or the Chat sidebar.

### 2. The agent opens a chat (D-03, D-12 … D-15)

- **`ocw_chat_open { title, emoji?, message }`** (`POST /agent-channel/v1/chats/open`,
  `apps/api/src/modules/agent-channel/chats-open.ts`), offered only to personal agents and only in turns run for their
  owner (any trigger). One audited decision (`agent.chat.opened`: agent, conversation, event ids and
  `outsideContent`); at most 20 a day per agent under an advisory lock (a fixed sentence when the cap is hit), within
  the claim's per-turn cap of 8 calls; idempotent by turn and a content key (`c-` + 32 hex of the normalised title and
  message), so a redelivered dispatch answers the same chat (`created: false`, neither counted nor audited again). The
  emoji is a key of the closed list or left out.
- **D-12 — no turn is started.** The tool posts the agent's first message and returns; the owner's reply continues the
  work in that chat. `chat_open` is recorded as the chat's and the message's origin.
- **D-13 — the opened-chat notification.** The first message of an agent-opened chat raises a notification of the new
  kind `agent_chat_opened` at the default level ("{Agent} opened «title»", U-6), opening `/agent/c/<id>`; later
  messages follow the DM rules.
- **D-14 — tainted opens are allowed and audited.** The target is the owner's own private chat, so a turn that read
  outside content may open one; the turn's taint carries into the new chat (`agent_chats.tainted`) and the audit row
  says `outsideContent: true`.
- **D-15 — `automations.dm_delivery`** (`same | new_chat`, a CHECK ties `new_chat` to a `dm` target). A personal
  agent's bot-turn automation into its DM may deliver **A new chat each run** (the default for new ones): each run, and
  each inbound item, opens its own chat titled after the automation with 📅 or 🔔, keyed by the run id or the item's
  event id. Existing automations keep `same` and the DM byte for byte. Team bots keep `ocw_conversation_open`.

### 3. Titles, emoji, list management (D-04, D-05)

- A person-started chat names itself after the first exchange: one small-model call on the owner's own model through
  ai-chat's one-shot door answers `<emoji-key> <title>`, billed once to the owner (`agent_chat_title`); a refused or
  missing answer keeps the heuristic title and the origin's default emoji. The emoji list is closed (24 keys in
  contracts). A rename or an emoji the owner picked always wins (`title_source = 'user'`).
- `pinned_at` on `conversation_members` (generic, per member), archive (the owner's own; a new message unarchives),
  mark unread, **Mark all as read** per agent, search over titles and content including archived chats, agent chats in
  the global search and ⌘K, all owner-only and through the resolver's readable set. List organisation (rename, emoji,
  pin, archive, read-all) is not audited.
- Agents get a colour from a closed palette of eight theme tokens (`agents.color`, default derived from the id).

### 4. Origin per turn and per message (D-07, A3)

- `agent_turns.origin_kind` (`mention | reply_mode | automation | automation_item | consult | work_session | task |
  chat_open`) and `origin_ref` (the source's stable id) are written at the single turn insert; the agent's posts for
  that turn store the same origin and the turn's event id at insert. REST and `message.created` carry `{ kind, refId }`
  only, never a name.
- **Names per viewer, never on realtime.** The module that owns each source resolves its name for the viewer at read
  time through one seam (`core.originNames`, `apps/api/src/lib/origin-names.ts`): an automation's name only for its
  run-as person or an `automation.manage` holder, a Work Zone session's title only with `work_session.read`, a task's
  goal for readers of its conversation. REST reads and `GET /api/v1/origins` answer `name: null` otherwise; the web
  shows the kind only ("From a scheduled task"). A chip shows on every non-person origin (U-8).

### 5. Stop is platform-authoritative (D-09, D-17)

- **`POST /api/v1/agent-turns/:eventId/stop`** (`apps/api/src/modules/agent-channel/turn-stop.ts`) for the person whose
  message started the turn, the owner of the agent chat or DM, or a channel moderator; an AI chat's owner or an admin as
  such cannot stop someone else's turn, and an unreadable or unknown turn is the same 404. One conditional update sets
  `agent_turns.stopped_at` / `stopped_by_user_id`; the cell gets the ids-only `agent.turn_stop.v1`, readers the ids-only
  `agent.turn_stopped`, and `agent.turn.stop` is audited once. Stopping a task's turn stops the task; stopping a chain's
  root turn cancels the chain (`user`).
- **Every choke point refuses a stopped turn:** the claim's conditional UPDATE (`stopped_at IS NULL`, race-free),
  `/tool-calls` before any approval or grant, `liveTurn`, `findTurn` and the reply target (posts and cards answer 409
  `turn_stopped`, audited `agent.message.refused`), typing and activity, and every Agent Channel cell route that takes an
  `eventId` (62 routes, swept by `turn-stop-routes.int.test.ts` from the OpenAPI document). A stop racing a count is
  re-checked in the counting statement.
- **The cell aborts the run.** The OpenClaw plugin keeps one `AbortController` per turn, fed to OpenClaw's
  `replyOptions.abortSignal`; the stop frame is handled on a control fast path at admission, never queued behind the
  stream's eight running turns, and aborts exactly that event id of that bot (OpenClaw maps it to `user_abort` and
  closes the run's tool authority). A stopped turn is terminal and silent: no retry, no failure reply, no error count;
  it reports done as **stopped**, never failed, and typing goes off once.
- The web shows "Working… · Stop" in the Agent chat header, the dock and the window, and "· Stop" on the typing line or
  live row elsewhere (one Stop per surface, U-5).

### 6. One right dock and the chat window (D-06, D-18)

- **One right dock** in `AppShell` with a typed content union (`agent_chat` now; files and Work Zone sessions later),
  resizable by drag and by keyboard (a WAI-ARIA window splitter, 320 px to 50 vw), remembered in `useShellPrefs`. It
  pushes the page from 1280 px, overlays it and starts collapsed from 768 to 1279 px and beside a thread panel (U-3), and
  is a full-screen sheet on phones. The channel thread panel is unchanged.
- **Open in a window:** on the desktop app the renderer calls the checked IPC `ocwDesktop.openChatWindow(id)`; the main
  process validates the UUID and builds `<its own web origin>/agent/c/<id>?window=1` itself (the renderer never passes a
  URL), one hardened, navigation-pinned 480 × 760 window per chat whose privileged calls fail closed. On the web a popup.
  The `?window=1` layout runs no notifier, so notifications are never duplicated.

### 7. The Agent section (D-01, D-08, D-11)

**Agent** is a main navigation entry after Chat with an unread badge (U-9): `/agent`, `/agent/<botId>`,
`/agent/<botId>/c/<id>`, plus `/agent/c/<id>` and `/agent/<botId>/new` for windows, ⌘K and notifications (U-10). A
switcher with colours and New agent (under the cap and `bot.create_personal`), an empty state when the person has none,
and the entry hidden when the cap is 0. Personal-agent DMs leave the Chat sidebar; old `/chat/dm/<id>` links redirect
to the section keeping `?m=`. The list reserves an empty fixed-entries slot for group 2.

### Assumptions as resolved

- **A1 — the provider stream is cancelled by the abort: confirmed on a real cell.** The Stop case of
  `scripts/cell-proof.sh` (pinned OpenClaw 2026.9.7, the fake model's `[[slow]]` stream, 2026-12-10) stopped a
  streaming personal-agent turn through the API: within 50 ms of the stop frame the cell logged `stopping turn <id>`,
  OpenClaw's `reply_operation_aborted` and `model fallback chain stopped: reason=caller_signal_aborted` (the provider
  request's own signal was aborted), and the plugin's `<id>: stopped`; afterwards no message of that turn was stored,
  the turn row was stopped and done, and `agent.turn.stop` was audited (`07.23-VALIDATION.md`). Whatever a provider
  does after an abort, the API refusals above keep the turn inert.
- **A2** — `automations.dm_delivery` column (§ 2), not a new target kind.
- **A3 / U-8** — chips only for non-person origins (§ 4).
- **A4** — `agent_chat` is opt-in on surfaces, never in the default kinds (§ 1).
- **A5** — no RLS backstop on `messages` (the hot path); agent chat messages are resolver-guarded like DM messages,
  with the `agent_chats` and member backstops in the database.
- **A6** — the emoji is a closed-list key in a one-line `<key> <title>` answer; anything else gets the origin default.
- **A7** — the fake model's `[[slow]]` stream (40 deltas over 4 s) gives the abort a running stream to cut; it reads
  the directive from the human's message, since OpenClaw sends its context block as a later user message.
- **A8** — eight colour tokens with contrast proven in both themes.
- **A9** — the kind guard (§ 1).

## Consequences

- **Nothing existing moves.** DMs, their history and their automations work as before; the DM is the first agent chat.
  Team bots, channels, groups and AI chats are unchanged. Personal-agent DMs no longer show in the Chat sidebar (the
  Agent entry and its badge replace that visibility).
- **Every new conversation kind** must be added to the contracts traits map; the guard fails otherwise.
- **The cell must run the 07.23 plugin** for Stop to abort the model run; an older cell ignores the stop frame, and the
  API's refusals still make the stopped turn inert.
- **Release note:** members see a new Agent entry; new personal automations deliver a new chat per run by default.

### Known limits

- Stopping a consulted bot's in-flight turn (subagents) comes with E9; Stop on a chain's root cancels the chain only.
- Group 2 adds the fixed entries (Approvals, Notices, Scheduled tasks), question cards and tasks in the section; the slot
  exists, nothing is built in it.
- The DM stays `kind = 'dm'`; it is never converted into an `agent_chat`.
- `ocw_chat_open` starts no turn (D-12); an agent cannot keep working in a chat it opened without the owner's reply.
- The ⌘K Messages section still finds messages of a deleted agent's chats (product call, `deferred-items.md`).

### Validation

Contracts unit tests (kinds, emoji, colours, chat DTOs, frames); real-PostgreSQL integration tests for the schema, RLS
and guards (`agent-chats-schema.int.test.ts`, `agent-chats.int.test.ts`), delivery and tool parity, `ocw_chat_open`,
the new-chat automation delivery, titles, list and search, origins and their names, Stop and its 62-route sweep, and the
upgrade; OpenClaw plugin tests for the per-turn abort, the control fast path and the tool; desktop IPC and window tests;
web static-markup tests; the e2e specs `agent-section.spec.ts`, `agent-dock.spec.ts`, `agent-chat-header.spec.ts`,
`agent-row-menu.spec.ts` and the updated regressions with the `0723-*` screenshots at 390 and 1440 px (and the 480 px
window) in both themes, axe clean. Gate evidence: `07.23-VALIDATION.md` and `07.23-36-SUMMARY.md`.
