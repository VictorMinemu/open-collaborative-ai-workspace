# ADR-0060: Approvals, notices and questions: one inbox over the existing decision paths, owner-only notices, a question card the turn's human answers once, and reminders and dated runs as automations

## Status

Status: Accepted. **Date:** 2026-12-10. **Deciders:** Víctor Ruiz (Autofy Labs). Requested by the owner on 2026-12-10
(items A4, E3, B4, E1 and E2 of the "Agentes OCW" research report, wave 1, group 2) and decided under the owner's
standing autonomy grant ("ponte a programar hasta que esté todo, quiero la más alta calidad"); the owner reviews the
group before it merges ("cuando acabes cada grupo me gustaría parar y poder revisarlo"). The decisions are D-01 … D-36
in `.planning/phases/07.24-approvals-notices/07.24-CONTEXT.md` (D-22 … D-33 resolved after the research, D-34 during
planning, D-35 and D-36 at plan check), the UI contract `07.24-UI-SPEC.md` and the research's assumptions A1 … A10
(`07.24-RESEARCH.md`). Recorded at the phase gate (plan 07.24-45) from what the forty-five earlier plans built; every
example name below is fictional. No accepted ADR is edited or superseded.

**Builds on:**

- [ADR-0017](0017-sign-in-with-chatgpt-per-member.md) / [ADR-0018](0018-ai-chat-run-loop-and-model-gateway.md): the pay rule
  (the asker pays) and the model gateway; nothing in this phase reaches the AI SDK, so `model-gateway` stays its only
  resolver (the `digest` action keeps its `ModelRef`).
- [ADR-0019](0019-multiplayer-ai-chats.md): structural attribution; a question's answer is the person's own message with
  a structural reference, never a text prefix.
- [ADR-0020](0020-agent-personas-and-agent-cards.md) / [ADR-0027](0027-agent-to-agent-consultations.md): agents act only
  through the Agent Channel API and typed cards; `question` is one more platform-owned card kind.
- [ADR-0023](0023-scoped-memory-files-and-approve-and-apply.md): the `approval` module (one-use, hash-bound, never auto-approved) and the
  restrictive owner-policy pattern the notices table copies.
- [ADR-0026](0026-per-tool-approvals-and-work-zone-proposals.md): per-tool approvals and their in-card decision, reused unchanged by the inbox.
- [ADR-0028](0028-automations-and-job-scheduler.md) / [ADR-0039](0039-automation-fan-out-and-team-mentions.md): automations
  run as their creator, pg-boss with ids-only payloads, caps, `automation_item` turns and keyed dedupe in
  `automation_conversations`; reminders, one-offs and dated runs are automations.
- [ADR-0038](0038-bot-work-zone-orchestration.md): Work Zone session proposals only the asker starts, listed as they are.
- [ADR-0042](0042-long-running-bot-tasks.md): long tasks, whose end now also writes a notice.
- [ADR-0044](0044-subscription-account-pool.md): the pool's health alerts, whose recipients now also get a notice.
- [ADR-0059](0059-agent-section-and-agent-chats.md): the Agent section, agent chats, origins and the empty fixed-entries
  slot this phase fills; `ocw_chat_open`'s bell row becomes a notice (§ 6).

## Context

Before this phase every decision that waited for a person lived only where it was raised: a per-tool approval card in
the thread of the turn that asked, a memory or automation proposal as an `approval` card, a Work Zone proposal as a card
the asker starts. Nothing listed "what is waiting for me", so a decision raised in a chat the person was not looking at
stalled the turn, and long tasks with it. Everything the system told a person (a run failed, a task finished, an account
needs sign-in, the agent opened a chat) arrived as chat posts or bell rows mixed with conversation and could not be
postponed, finished or silenced. The agent could only ask in prose; nothing guaranteed one answer. Automations ran only on
a recurring schedule (or webhook or mail), forever, on the bot's own model; there was no "do this once on Friday", no end
date, no "remind me" that does not start a full agent run, and a date inside a board record could not trigger anything.

## Decision

### 1. Approvals aggregates; it never decides (D-01 … D-04, D-28, D-36)

- **One read-only module** `apps/api/src/modules/approvals-inbox/` (`GET /api/v1/approvals-inbox`) asks each owning
  module, through its public `index.ts`, for what is pending for the viewer: `ApprovalService.pendingForViewer` (memory
  proposals, automation proposals, per-tool approvals, Work Zone starts and every other registered kind whose own
  decider check passes; a keyset scan, at most 1000 rows) and the question bridge's `pendingFor`. No cross-module SQL
  join and no second rule: an item is listed only when its module says the viewer may decide it. Items are merged
  expiring-soonest first, capped at `INBOX_LIMIT = 100`, with an uncapped `total` and per-conversation counts.
- **D-02/D-03: no new decision path.** The page's Approve, Reject, Start, Dismiss and question buttons call exactly the
  routes the in-chat cards call (the card route when the item has a pointer, else `POST /approvals/:id/decision`),
  always with the same `actionHash`, the same one-use grant, the same arguments for flagged tools and the same audit.
  An inline decision is offered only for `memory.write`, `tool.call`, `work_zone.start` and `automation.create` whose
  card offers the in-card decision and shows the exact action; summary or `review_only` tool calls, HR kinds and every
  other kind show **Open**. No bulk approve, nothing auto-approved. A race with the in-chat card is settled by the
  existing claim (`[200, 409 approval_already_decided]` on both routes, proven in `inbox-race.int.test.ts`); the loser
  sees "Already decided" and the item leaves.
- **D-36: readable context only.** A pending decision whose decider is the viewer is always listed (it already appears
  in `/approvals`), but its "Go to message" pointer, conversation name and per-chat "Needs you" marker appear only when
  the viewer can read that conversation (`chat/inbox-pointers.ts`, the resolver's readable set); nothing about an
  unreadable conversation is revealed. **Questions differ (plan 16's deliberate deviation):** a question whose card is in
  a conversation the asked person can no longer read is not listed at all, because it can only be answered through the
  card route, which reads the conversation first and answers 404; D-02's "never listed" applies to questions, D-36's
  "listed without its link" to approvals.
- **D-28:** the top-level `/approvals` page (07.5) and `/memory/proposals` stay untouched; `/agent/approvals` is the new
  viewer-wide list. The Agent navigation entry shows a dot, chat rows a "Needs you" marker (D-04), both live from the
  viewer's `user:` stream.

### 2. Notices are owner-only records written through one function (D-05 … D-09, D-25, D-29, D-33)

- **D-05: records, not messages.** `app.notices` (migration `20261210191308_approvals_notices`): one person's notice,
  an optional agent, a kind and a source from the closed lists of `@ocw/contracts` `notices.ts` (14 kinds, 6 sources:
  `agent`, `automation`, `task`, `reminder`, `system`, `follow_up`), a source reference and a link target by stable ids,
  state `open | seen | snoozed | done`. Never a chat message, never in search, never visible to admins.
- **D-29: one writer.** RLS is owner-only plus the strict RESTRICTIVE backstop (`notices_owner_only`); INSERT and
  TRUNCATE are revoked from the app role. Every insert goes through the `SECURITY DEFINER` function
  `app.insert_notice(...) RETURNS TABLE (id, silent)` (pinned `search_path`, executable only by `ocw_app`), which checks
  the owner is an active member of the tenant, refuses an unknown agent, and applies mute, digest silence and the
  per-person dedupe key in one place. Producers that run with no user (scheduler, jobs, pool health) or as another
  person (a moderator stopping a task) write their notice in the same transaction as their fact without ever reading
  anyone's notices. `apps/api/src/lib/notices.ts` (`createNoticeWriter`) is the only caller, and the Semgrep rule
  `ocw.notices-direct-write` fails CI on any other insert path.
- **Producers (D-06):** `ocw_notice` (personal bots, owner turns, 20 a day per bot under an advisory lock, a muted call
  not counted, audited `agent.notice.sent`); automations (`run_failed`, `paused`, `budget_hit`, `model_refused`,
  `done`, a missed one-off); long tasks (`task.finished` / `task.stopped`; a moderator's Stop still tells the requester,
  the requester's own Stop never does); the pool (`system.account_needs_sign_in`, `system.setup_token_expiring` to every
  alert recipient); reminders; `system.agent_chat_opened` (§ 6); the daily summary. `follow_up.due` is reserved for E7
  with no producer. Every existing chat post and bell entry stays (A8: the task post stays beside its notice), except the
  one bell row of D-30.
- **D-25: free text is inert.** Titles are composed by the server from fixed sentences plus names (`composeNoticeTitle`;
  a long title shortens the names, never the sentence). Only `agent.notice`, `reminder` and `digest.daily` carry a body,
  plain text written by the bot or the person, capped (title 120, body 500, A9), rendered as untrusted text, never
  Markdown, never audited, never searchable.
- **D-07: actions.** Seen, Snooze (1 hour, Tomorrow 9:00, Next Monday 9:00, Pick a date and time, at most one year, in
  the person's zone), Done (purged after 30 days by the daily `notice.purge` job), Mark as new, Mute this kind (per
  person × kind; reminders, the two pool kinds, the daily summary and follow-ups are not mutable, 409
  `notice_kind_not_mutable`) and Clear all (`POST /me/notices/clear-all`). A snoozed notice returns through the ids-only
  `notice.unsnooze` job (`{organizationId, noticeId}`, `startAfter` = the stored instant, idempotent through
  `app.unsnooze_notice`), with `returned: true` on its `notice.updated` so the web toasts it once.
- **D-08/D-33: daily summary.** Off by default; on/off and time (default 09:00) per person
  (`GET/PUT /me/notice-preferences`). When on, digestible kinds arrive silent (no toast, no live bump) and a pg-boss sweep
  every 15 minutes (`notice.digest`, `app.due_notice_digests`, A7) composes one deterministic "Daily summary" notice per
  person and local date from counts and titles, with no model call; non-digestible kinds (reminders, security, the
  summary itself) always arrive live.
- **D-09: realtime and audit.** Notice events (`notice.created`, `notice.updated`, `notices.cleared`) go only to the
  owner's `user:` stream. Audit carries ids only, never a title or body: `notice.muted`, `notice.unmuted`,
  `notice.cleared_all`, `notice.digest_settings_updated` and the `ocw_notice` decisions; per-notice seen, snooze and done
  are personal reading state and are not audited.

### 3. The question card (D-10 … D-12, D-31, D-35)

- **D-10/D-31: `ocw_ask` on every bot.** `POST /agent-channel/v1/questions` posts a platform-owned `question` card
  (`{question, options: 2-6 labels, allowOther?}`, limits in `questions.ts`). The asked person is always **the turn's
  human**, decided by the server, never by the model, so team bots may ask too (A1); never on the HR-locked turn. One
  open question per turn, at most 5 open per conversation (`question_cap`, under the `ocw:ask:<conversation>` lock);
  audited `agent.question.asked`.
- **D-11: one answer, everywhere.** `POST /api/v1/cards/:messageId/answer`: only the asked person (403 `not_asked`);
  a one-shot conditional claim (`answered_at IS NULL`) and the answer insert in one savepoint, so two concurrent answers
  give one 200 and one 409 `question_already_answered` (`questions-race.int.test.ts`); 409 `question_expired` after 7
  days (the ids-only `question.expire` job closes the card "No answer — expired" and audits `agent.question.expired`);
  non-readers get 404. The card updates on every device through `question.updated` on the asked person's stream.
- **D-12: the answer is the person's turn.** The answer is a real message authored by the answerer in the card's
  conversation (the card's thread in channels) with a structural `messages.answers_question_id`, delivered to the bot
  through the chat → agent bridge as that person's turn with origin `question_answer`; the answerer pays. Audited
  `agent.question.answer` with ids only, never the answer text.
- **D-35: taint is sticky across the question.** `agent_questions.outside_content` records whether the asking turn had
  read outside content; the answer turn inherits it (ADR-0039's sticky rule), and the question text and labels in the
  answer's context block are framed as untrusted data (`question_answer` block, `untrusted: true`). A question from a
  clean turn gives a clean answer turn; "Other…" free text is the person's own input.

### 4. Reminders, one-offs, end dates and dated runs are automations (D-13, D-14, D-16, D-17, D-26, D-27, D-34)

- **One scheduler, one list.** `automations` gains `schedule_kind` (`cron | once | board_date`), `run_once_at`,
  `ends_on`, `ended_at`, `end_reason`, `board_date_field`, `board_date_offset_days`, `model_provider`, `model_id` and
  `reminder_note`, with named checks. The person's zone (§ 7) is the default for every schedule.
- **D-13/D-14:** Run once at a local date and time (at least 5 minutes ahead, at most one year, resolved with `Intl`
  across DST); an optional inclusive end date on recurring schedules.
- **D-26: ended at the tick.** When the scheduler finds no next instant (a once already fired, or the next instant is past
  the end date) it sets `ended_at`, `end_reason` (`once | end_date | missed | cancelled`) and clears `next_run_at` in the
  same row lock, bumping `version`; status values stay unchanged so every existing query keeps working (A6: a one-off
  missed by more than 6 hours ends as `missed` with a notice and no run). Audited `automation.ended`. Ended rows answer
  409 `automation_ended`, are listed under Done, and lose Run now, Pause and Resume in the UI.
- **D-16: reminders.** An automation with action `reminder` lands one `reminder` notice for its owner per fire
  (`automation.reminder_sent`) and starts no agent run, no cell event and no turn; "and have the agent do it" is the
  normal agent-run action. Once or recurring with an optional end date.
- **D-17/D-27: "N days before a date" on a board.** `schedule_kind = 'board_date'`: a board channel the creator can read,
  a date field of its record template, an offset of 0-60 days and a time of day. Once a day at that time in the
  creator's zone the sweep (`chat/board/due-cards.ts`, `automation/board-date.ts`) finds live cards whose date is today +
  N, re-checking readability as the creator at every run (lost access → the run is skipped with `board_not_readable` and
  a `run_failed` notice), at most `BOARD_DATE_CARDS_PER_RUN = 50` cards; each card is deduped in
  `automation_conversations` by an HMAC of `card:<cardId>:<date>`, so a moved date fires again and a re-run never
  doubles. A reminder writes one notice per card. Fan-out is refused for board dates. Audited
  `automation.board_date_run`.
- **D-34: two delivery rules.** A **team bot** gets one tainted `automation_item` turn rooted on the card, in the card's
  thread. A **personal agent** never touches the board: the board is only the source, and each due card opens one NEW
  agent chat of the owner (open key `board:<automationId>:<cardMessageId>:<cardDate>`) whose first message is a
  server-composed platform card with the card's title and template fields (inert Markdown, mentions defused, at most 12
  fields, an outside-content notice), composed as the owner after re-checking the board, followed by one tainted
  `automation_item` turn in that chat. `deliverAutomationItem` accepts an `agent_chat` only for `board_date` and only
  when the chat names this bot and the run-as person, checked before any read. The agent is never a board member and
  nothing is written to the board.

### 5. Agent tools and proposals (D-19, D-31)

- `ocw_reminder_create`, `ocw_reminder_list`, `ocw_reminder_cancel` (`agent-channel/reminders.ts`) are offered only to
  personal agents in their owner's turns, decided as the asker, each inside a savepoint, audited
  `agent.reminder.created` / `.cancelled` / `.refused` with ids, flags and the code only. Every refusal answers
  `{ok: false, code, sentence}` from a closed set. A notice-only reminder for the asker is created directly.
- **D-19: anything that runs later is a proposal.** A one-off task, an agent-run reminder or a date trigger goes through
  the existing `automation.create` proposal (ADR-0028, `proposeInTurn`): it appears in Approvals inline (A10) and starts
  only after the person approves; the approval gate is untouched. `ocw_automation_propose` now also proposes once
  schedules and end dates.
- **D-31: outside content.** `ocw_ask`, `ocw_notice` and notice-only reminder create and list are allowed after outside
  content (claimed with the turn's `outsideContent`, like `ocw_chat_open`, A2); an agent-run proposal and cancel are
  refused when tainted (the proposal route's 403 `tainted`).
- The agent lists and cancels only its owner's schedule-triggered `agent_turn` and `reminder` automations for that bot.
- The five new tools (`ocw_ask`, `ocw_notice` and the three reminder tools) raise the platform reserve from 27 to 32.

### 6. "Agent opened a chat" became a notice (D-30)

The `agent_chat_opened` bell row of ADR-0059 § 2 (D-13 there) is replaced, for the owner only, by a
`system.agent_chat_opened` notice ("Nova opened «Release notes»", link to the chat, dedupe per conversation); the OS
popup follows the notice. Every other bell entry and every chat post stays exactly as before, and old
`agent_chat_opened` rows still list and render.

### 7. The person's time zone (D-18, D-32)

`app.person_preferences.time_zone` (validated by `isKnownTimeZone`), exposed as `MeResponse.timeZone` and set with
`PUT /api/v1/me/time-zone` (`account.manage` on self, audited `person.time_zone_updated` only on change). The web sets it
silently from the browser once when empty, and the profile edits it. Every agent turn, automation run and fan-out item
carries the run-as person's zone and today's local date. The server never parses natural language: the model sends local
date-times and a zone, the server validates them.

### 8. The real run rule and the caps (D-22, D-23)

- **D-22: there is no organization-wide run counter.** The "288" of ADR-0039 is `bot_policies.max_runs_per_day_cap`, the
  ceiling of each automation's own `max_runs_per_day`. A one-off is one run of its own automation and respects it
  trivially; the ≥ 5 minute interval holds for recurring schedules. No new counter.
- **D-23: one more cap.** Reminders and one-offs have their own cap, `REMINDER_CAP_PER_BOT = 100` active per person per
  bot (409 `reminder_cap`), checked under the existing `automations:cap:<user>` advisory lock and re-checked when an
  update moves a row between caps; reminders and ended automations leave the existing per-person count (default 10),
  which keeps its meaning for recurring agent runs.

### 9. Model per automation, on the bot's catalog (D-15, D-24)

- **The bot catalog, never the AI SDK.** The choice is stored as `{provider, modelId}` and checked with the bot form's
  `isModelAllowed` (and, for personal bots, `bot_policies.personal_allowed_models`) at every save and again at every fire
  as the run-as person; refused at fire → the run is skipped (`model_not_allowed`, audited `automation.run_skipped`) and
  the owner gets an `automation.model_refused` notice, never a silent fallback.
- **Where it applies.** Only to `agent_turn` automations that own their OpenClaw session: a personal agent's DM target
  delivered as "A new chat each run" (`model_needs_new_chat` otherwise). Because "A new chat each run" is personal-only,
  team bots cannot take a model; UI-SPEC § 8.3 drew Model for team bots and the API rule wins (plans 03, 17, 38).
  Reminders, webhook and mail triggers and Before a date never show it.
- **In the cell.** The `/cell` snapshot carries each bot's `extraModelRefs` (the models of its active automations,
  allowed and not its own, at most 20); the reconciler writes `modelPolicy.allow` for every bot (OpenClaw treats an empty
  list as "any model", so every bot now has one) and declares the extra models on their provider; before dispatching a
  run the plugin switches that run's session through the gateway's `sessions.patch` (session scope only, nothing written
  to config), accepting only the bot's own model or a snapshot extra so a forged event cannot widen the allowlist. Any
  failure is the terminal `model_patch_failed` reply, never a fallback.
- **D-24 spike record**, quoted verbatim from the two summaries:
  - `SPIKE D-24: PASS` (`07.24-05-SUMMARY.md`: on the pinned OpenClaw 2026.9.7 cell the plugin's
    `createSessionModelPatcher` switched one DM session from `fake/mock-1` to `fake/mock-2`, OpenClaw refused
    `fake/mock-3` as outside the bot's allowlist, and `sessions.patch {model: null}` reset it; A3 and A4 resolved).
  - `SPIKE D-24 (plugin path): PASS` (`07.24-26-SUMMARY.md`: proof step `m2.` on the real cell, an automation saved on
    `openai-compatible/mock-2` answered `model=mock-2` while the DM kept `mock-1`; `a|b|m|m2` 4 passed).
  - Neither line reads `NOT RUN (no Docker)`; both steps ran on a real cell. The gate re-run is in `07.24-45-SUMMARY.md`.
- **Shipped:** `MODEL_PER_AUTOMATION_ENABLED = true` in `packages/contracts/src/automations.ts`, so the **Model field
  ships visible** (while `GET /automations/options` answers `modelPerAutomation: true`); the hidden branch (400
  `model_per_automation_off`, no Model section) is built and tested but not shipped, because both spike lines passed.

### Assumptions as resolved

- **A1** — `ocw_ask` is offered on every bot's turns with a person (§ 3, D-31).
- **A2** — `ocw_notice` and notice-only reminders are allowed after outside content, claimed with `outsideContent` (§ 5).
- **A3** — the plugin's gateway client may call `sessions.patch`: proven on a real cell (§ 9).
- **A4** — a patched model must be allowed and declared in the cell: the reconciler writes `modelPolicy.allow` and the
  provider extras (§ 9).
- **A5** — the e2e fake-cell directive syntax `[[call ocw_<tool> {...}]]` was unchanged and extended to the five tools.
- **A6** — a one-off missed by more than 6 hours ends `missed` with a notice (§ 4).
- **A7** — the daily summary is a 15-minute sweep, so it can arrive up to 15 minutes after its time (§ 2).
- **A8** — the task-end chat post stays beside the notice; only the agent-opened-chat bell row was replaced (§ 2, § 6).
- **A9** — notice caps title 120, body 500 (§ 2).
- **A10** — `automation.create` proposals are decided inline in Approvals (§ 1).

## Consequences

- **No regression by construction.** In-chat approval cards, the 07.5 `/approvals` page, existing schedules, fan-out,
  inbound, digests, long tasks, DMs and agent chats work as before; regression plans 43 and 44 re-ran their suites and
  specs green (`07.24-43-SUMMARY.md`, `07.24-44-SUMMARY.md`).
- **Every new notice producer** writes through `createNoticeWriter` in its fact's transaction with a dedupe key; the
  Semgrep guard refuses a direct insert. Every new notice kind is added to the closed list in contracts and to the SQL
  function's kind arrays together.
- **Every new approval kind** appears in Approvals as soon as its module's decider check passes; it shows **Open** unless
  it is one of the four inline kinds.
- **Test-only routes** (`POST /api/v1/test/questions/:id/expire`, `POST /api/v1/test/notices/digest-now`) are mounted only
  when `OCW_TEST_ROUTES=on` (default on only under `NODE_ENV=test`; `on` is refused in production); the isolated e2e and
  CI turn it on.
- **The cell must run the 07.24 plugin** for a per-automation model; on an older cell the run's model patch is absent and
  the API's refusals still keep the automation on allowed models only.
- **Release note:** members see Approvals, Notices and Scheduled at the top of the Agent section, toasts for notices,
  and new "Remind me", Once, Ends on and Before a date options in the automation form.

### Known limits

- A notice returning from snooze lands at its creation position in Open, not at the top (UI-SPEC § 6.3); fixing it needs
  a sort column, an index and a cursor change (plans 35 and 42, `deferred-items.md`).
- On phones the Snoozed tab shows the return time twice (cosmetic, `notice-row.tsx`, plan 42).
- The editor's Repeats "Next runs" preview reads "Fri, Dec 11" while the rest of the editor reads "Fri 11 Dec"
  (pre-existing 07.23 formatting, plan 41).
- A question in a conversation the asked person can no longer read is not listed in Approvals (§ 1, plan 16).
- Model per automation is only for a personal agent's DM runs delivered as a new chat (§ 9).
- `follow_up.*` is reserved for E7 (follow-ups) with no producer; E4 (pre-approved tools per automation) and E8 are not
  here. The Work Zone sidebar is unchanged.
- The New task sheet still offers Webhook and Mail triggers, whose automations are not listed under Scheduled.
- The desktop OS popup that follows a notice is verified by the owner by hand (Electron is not driven by the e2e).

### Validation

Contracts unit tests (notices, questions, inbox, automations, card and tool catalogues); real-PostgreSQL integration
tests for the schema, RLS, the DEFINER functions and the direct-insert refusal (`packages/db/src/notices-schema.int.test.ts`),
the inbox and its race (`approvals-inbox/inbox.int.test.ts`, `inbox-race.int.test.ts`), questions and their one-shot
claim (`questions.int.test.ts`, `questions-race.int.test.ts`), notices, snooze, digest and producers, once, end dates,
caps, the model check, reminders, board dates for team and personal agents, Scheduled, the reminder tools, the time zone
and the upgrade; OpenClaw plugin tests for the five tools, the session model patcher and the protocol mirror; web
static-markup tests; the e2e specs `approvals-notices.spec.ts`, `notices.spec.ts` and `scheduled.spec.ts` with the 156
`0724-*` review screenshots (39 screens at 390 and 1440 px in both themes), axe clean; real-cell proof steps `m.` and
`m2.`. Gate evidence: `07.24-VALIDATION.md` and `07.24-45-SUMMARY.md`.
