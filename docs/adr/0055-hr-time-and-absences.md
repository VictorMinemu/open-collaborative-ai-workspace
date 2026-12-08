# ADR-0055: HR time and absences: append-only clock facts, corrections with a manager step, and time in the month

## Status

Status: Accepted. **Date:** 2026-12-08. **Deciders:** Víctor Ruiz (Autofy Labs). Requested by the owner on 2026-12-07
(answers and corrections on the HR proposal) and decided under the owner's standing autonomy grant. The decisions are
D-01 … D-07 (the owner's), D-20 … D-37 (implementation) and D-40 … D-44 (research resolutions; there is no D-08 … D-19
or D-38 … D-39) in `.planning/phases/07.20-hr-time-and-absences/07.20-CONTEXT.md`, and the planner decisions
PD-01 … PD-31 in `07.20-01-PLAN.md` (the phase hub). The authoritative design is
`docs/superpowers/specs/2026-12-07-hr-area-design.md` (sections 7, 8 and 10). Recorded at the phase gate (plan
07.20-19, D-36) from what the eighteen earlier plans and the security review built; every name, date and figure below
is fictional.

**Supersedes:** none. **Amends by addition, without editing it:** [ADR-0054](0054-hr-area-agent-run-pay-cycle.md). The
07.19 engine, lens, audience rule, month card, Confirm and Reopen stand as recorded there; this record adds time facts
next to them. No accepted ADR is edited.

**Builds on:**

- [ADR-0054](0054-hr-area-agent-run-pay-cycle.md): module `hr`, grains `hr.read` / `hr.manage`, the HR lens set only in
  `hr/access.ts`, append-only facts, the pure engine in `@ocw/contracts` `hr/`, the month snapshot and hash, the HR
  agent and its `ocw_hr_*` tools decided as the turn's human with personal data only in a 1:1 DM.
- [ADR-0020](0020-agent-personas-and-agent-cards.md): the HR agent is an ordinary team agent; its cards are platform
  cards whose decision is one audited server call.
- [ADR-0023](0023-scoped-memory-files-and-approve-and-apply.md): one-use, hash-bound approvals applied by the
  `approval` module, never auto-approved. Corrections and time off add three approval kinds.
- [ADR-0028](0028-automations-and-job-scheduler.md): pg-boss, ids-only jobs, the Control Plane as the only scheduler,
  a SECURITY DEFINER `due_*` read with one tenant transaction per due organization.
- [ADR-0042](0042-long-running-bot-tasks.md): the shape of a platform tool family (names in `BUILTIN_TOOLS`, the
  plugin mirror and parity test, server-side bounds, offered by `turnPolicy()` only where it applies).

## Context

- **The owner asked that everyone clocks in** (D-01, D-02), from the main sidebar, with big labelled buttons, and that
  each person can ask the HR agent about their own hours and time off.
- **Unclosed days happen** (D-04): people forget to clock out. The agent must ask, the person must be able to fix it,
  and **every correction must leave a record**. A silent edit of a time entry is exactly what a pay dispute needs not to
  find.
- **Two kinds of groups** (D-03): for the remote team clocking is **monitoring** (pay never depends on it; the agent
  warns about too many or too few hours, missing entries and unclosed days); for the local team pay is **per day** and
  a scheduled working day neither worked nor covered by approved time off or a holiday is deducted.
- **A workers channel** (D-05): when someone has not answered and is not around, the agent asks the team whether they
  are, and tells the managers. Nothing personal may appear there.
- **Vacations and holidays** feed the same month (D-28 … D-31), and an allowance nobody set must never be guessed (D-41).
- **The 07.19 month already pays people.** Organizations paying with 07.19 must see no new deduction on the day 07.20
  is deployed (PD-31), and a month built before 07.20 must still confirm with the same hash (PD-02, PD-18).

## Decision

### 1. The clock (D-01, D-02, D-20, D-22, D-34, PD-03 … PD-07, PD-26, PD-30)

- **Who:** anyone with a workspace account linked to an HR person; people without an account have no clock. The
  control renders nothing unless module `hr` is on and `GET /api/v1/hr/clock` says `available` (PD-26), so nobody else's
  layout changes. It sits in the rail just above the user name (collapsed: a dot with the time; phones: the top of the
  menu sheet): Clock in, Pause with a break type (the select only with two or more types; 1-6 labels, default Break,
  Meal, Personal), Resume, Clock out, and the day in words (`In 09:02 · Breaks 0:30 · Out --:--`).
- **Append-only events** `app.hr_time_events` (`clock_in`, `break_start` with its type, `break_end`, `clock_out`,
  `void`), source `sidebar | panel | agent | correction`. `UPDATE`, `DELETE` and `TRUNCATE` are revoked; nothing is
  ever changed in place.
- **The server clock is the only time** (PD-03): `at` is the server's, read after the per-person lock; a client time is
  metadata. `local_date` is the person-local date of the session's clock-in in the zone in force (person
  `time_zone`, else the organization's); breaks and the clock-out inherit it. State and totals are derived by one pure
  `deriveDay` in contracts (it never throws, ignores voided events and flags invalid sequences); the browser never adds
  minutes it reports.
- **A person's own tap is bounded in the database**, not only in the API: the event guard (`app.hr_time_event_guard`,
  BEFORE INSERT) refuses, for a user's transaction without the lens, any void or correction fact, any `at` more than
  one minute from the server's `now()`, and any `local_date` outside the server's UTC date −2 … +1 days (every zone,
  plus a session started up to 16 h earlier). The lens and user-less transactions (a manager's record, jobs) are free.
- **Unclosed** (PD-04): an open session older than 16 h, or whose day is before the person's yesterday, reads `off`
  with `unclosed: { date }`, so the person clocks in today and fixes that day separately; a 22:00 → 06:00 shift stays
  `working`; today's own session is never forced unclosed.
- **One writer per person, idempotent, rate-limited** (PD-05 … PD-07): taps and corrections take
  `pg_advisory_xact_lock('hr_clock:<personId>')`, absences `'hr_absence:<personId>'`; every tap carries a `clientKey`
  (partial unique index), a retry answers the current state and a tap the state no longer allows answers 409
  `clock_state_changed`; 30 taps a minute per user, 20 corrections or absences a minute.
- **Cross-device:** a tap announces `hr.clock_updated { personId }` on the person's `user:` stream and their other
  devices refetch; the event carries no time.

### 2. Corrections and who decides them (D-04, D-21, D-42, PD-08 … PD-10)

- **Append-only corrections** `app.hr_time_corrections`: person, day, the derived day `before`, the events to add and
  the ids to void, the **required reason**, who asked (user or agent), `via panel | agent`, taint, `status pending →
  applied | rejected | cancelled` and `step person | manager`. Applying appends `source = 'correction'` events and
  `void` markers; the `after` is derived, never stored. The content columns are frozen by trigger for everyone, the
  lens included, and a decided correction never changes.
- **Times are local wall times** `{ date, time, nextDay }` converted on the server (a DST gap moves one hour later, an
  overlap takes the first); a future instant (`future_time`) or a resulting invalid day (`correction_invalid`) is
  refused, and the day is re-derived under the lock at apply (`not_on_day`).
- **The two-step rule.** A person's own correction needs the person's confirmation: the panel's submit is that
  confirmation; an agent's or a job's proposal is an `hr.time_correct` card in the person's DM. Then:
  - on a **`monitor`** day it applies at once;
  - on a **`deduct`** day or under **hourly** terms (pay depends on it) it moves to `step = manager` and **another HR
    manager** decides a second `hr.time_correct` request.
  `app.hr_needs_manager(person, day)` (SECURITY DEFINER, tenant-filtered, the policy of the terms in force, else of the
  first group, else `monitor`) is the API's authority and the database backstop: the event guard refuses a correction
  fact a person writes past the person step or on such a day, and the correction guard refuses a person applying one,
  skipping the manager step, or naming anyone else as decider. `needsManagerApproval` in contracts states the same
  rule and is cross-checked by tests.
- **A manager's correction of someone else** applies at once and the person is told in their DM with the HR agent
  (`time_corrected`).
- **Nobody decides their own pay-relevant correction or time off, managers included** (security review). A manager's
  own day never takes the manager path: it is a self-correction like anyone's, and its manager step is decided by a
  different HR manager. The `hr.time_correct` manager step refuses the person as decider even when they hold
  `hr.manage`; a manager-step correction never targets the requester's own day.
- **Own-record checks compare ids case-insensitively** (`isOwnPersonId` in `hr/corrections.ts`): a person id arrives
  as a string from routes and the agent, and the same uuid in another case is the same record, so neither the self
  rules nor the manager path can be reached by changing the case of an id.
- **History:** the day sheet shows Punches (voided taps kept and marked) and History (old → new, who, when, reason),
  for the person and for managers.

### 3. Following up unclosed days and the workers channel (D-05, D-26, D-27, PD-21 … PD-23)

- **Jobs:** `hr.time_tick` every 15 minutes over `app.due_hr_time_orgs` (organizations with an HR agent), which locks
  the organization's `hr_settings` row so two replicas never double-escalate; `hr.time_notify` with one handler per step
  (`correction_review`, `time_corrected`, `absence_review`, `absence_decided`, `unclosed_day`, `presence`,
  `managers_unclosed`, `anomaly_digest`, `absence_policy`), each added with its only producer; `hr.time_changed` (§ 5).
  Proactive posts happen only in these user-less jobs; a refused post is audited `hr.time_unposted { code }` and never
  fails the job.
- **The morning question:** at the organization's check time (default 09:00) in the person's own zone, one
  `unclosed_day` question per (person, day): a DM sentence plus a one-press `hr.time_correct` card proposing "I
  finished at HH:MM" (clock-in + expected daily minutes + breaks taken, capped at 23:59 local, never in the future). A
  correction that closes the day answers the question.
- **After 24 h unanswered:** if the person has no clock-in today, is not online, and today is a scheduled working day
  of theirs (not a holiday, no approved time off), one presence post goes to the workers channel and the managers are
  told; otherwise only the managers are told. `escalated_at` is set once.
- **The workers-channel privacy rule.** The workers channel (`hr_settings.workers_conversation_id`) must be a live
  public channel; the HR agent is a member. The **only** post there is one fixed, platform-composed presence sentence
  ("@x, are you around? I have no clock-in for you today.") whose variables are the directory handle and display name
  resolved from stable ids; the composer strips digits and `@` from the name and refuses a handle outside
  `[a-z0-9._-]{1,48}`. Never hours, pay, absences or reasons; a test asserts every post body matches the template.
  Personal detail reaches a managers' conversation only when `summaryAudience` says every reader is a manager;
  otherwise the post is a fixed pointer to the panel (ADR-0054's WR-05 rule).
- **The managers' morning digest:** once a day after the check time, yesterday's oddities (no entry on a working day,
  no clock-out, a day over 12 h, a break over 2 h, entries out of order) and on Mondays last week's deviations beyond
  the threshold (default ±15 %), for clock users only, from `clock_from` on.

### 4. Absences, policies, balances and calendars (D-28 … D-30, D-41, PD-11 … PD-17)

- **Absences** `app.hr_absences`: type, range, half-day flags, `proposed` (an agent request waiting for the person's
  card) → `requested` → `approved | rejected`; the person cancels their own `proposed` or `requested`; `approved` →
  `cancelled` only by a manager. Content frozen by trigger; rejected and cancelled never change; overlapping own
  requests are refused (`absence_overlap`) under the per-person lock.
- **Deciding time off:** a request opens ONE `hr.absence_decide` approval for the managers (person, type, dates,
  working days, balance before → after, who else is away, the note); one Approve is one audited call; the person is
  told in their DM. **A manager never approves, rejects, cancels or records their own time off** (`own_absence`); another
  HR manager does. A pending request is rejected, not cancelled, by a manager.
- **Types:** four built-ins (`vacation`, `sick`, `personal`, `unpaid`) plus organization types. Paid: vacation per the
  terms' `paidVacations`, sick and personal paid, unpaid never, a custom type by its flag.
- **Policies per type × group with an organization fallback** (D-41). `daysPerYear = null` is **Not set**: the balance
  says so, the panel shows it as a warning, and the HR agent asks the managers once to set it (`absence_policy`). It is
  never guessed; preset A seeds the rows with no allowance.
- **Balances in half days** by a pure function in contracts (`hr/absence.ts`): entitlement (`upfront`, or `monthly`
  completed months), joiners and leavers prorated by months employed, a capped one-level carry-over; remaining =
  entitlement + carry − approved, requests shown apart.
- **Working days of a request** = the person's scheduled weekdays (first group's `work_days` / `daily_minutes`, terms
  may set `weekly_minutes`; no group = Mon–Fri 8 h) minus their calendar's holidays, half flags counting one half.
- **Calendars** `app.hr_calendars` + `app.hr_holidays` per group or organization, entered by hand or pasted (each bad
  line reported by number); holidays are soft-removed, never deleted. No real dates are committed by any preset.

### 5. Time in the month: the engine, the cutoff, `clock_from` and reconciliation (D-25, D-31, D-40, D-43, D-44, PD-02, PD-18 … PD-20, PD-31)

- **Backward compatible engine** (PD-02): `HrEngineInput` gains optional `timeCutoff`, `timeFrom`, `timeRules`, group
  schedules, calendars and per person `time` (clock days) and `absenceDays`; `HR_ENGINE_VERSION` stays 1; the loader
  emits a field only when it carries information. A golden 07.19 snapshot recomputes byte for byte.
- **`clock_from`: no regression on day one** (PD-31). Clock data counts for pay and for `no_entry` notices only from
  `hr_settings.clock_from`, set once by a manager in Settings ("Start today" / "Start on …", shown read-only once set).
  While it is null the month is exactly 07.19's. In a period that straddles it, earlier days are assumed worked
  (`timeFrom`). Clocking, corrections, absences, the day views and the unclosed-day follow-up work regardless.
- **The snapshot cutoff** (PD-18): `timeCutoff = min(period's last day, the organization's yesterday at build)`. Clock
  days load from max(period start, `clock_from`) to the cutoff; Confirm reloads with the snapshot's cutoff, so a tap
  after the build never makes the month stale and a month built before 07.20 (no cutoff) confirms with its hash. Days
  after the cutoff are assumed worked; an unclosed or invalid day on or before it is never deducted, it is an
  `unclosed_day` attention item.
- **Derivation** (D-25, D-43, D-44): manual 07.19 inputs win per field; derived lines carry source `time`. Daily:
  expected days × rate plus paid absence and holiday parts; under `deduct` one deduction line per person and route
  lists the dates ("1 day × 70.00 EUR not worked (12 Mar)"); a worked day counts when closed, valid and at least the
  minimum (default 4 h). Hourly: closed minutes per rate segment, a held day at max(scheduled, recorded), paid vacation
  at scheduled hours (D-43). An approved `unpaid` absence takes `unpaid × amount / scheduled working days` off fixed
  monthly pay (`unpaidReducesMonthly`, default true; D-44). **`monitor` pay never depends on clock data.** Time
  anomalies (seven codes) join the month's attention items.
- **Reconciliation into the next open month** (D-40, PD-20). Every time-fact change (a correction applied, an absence
  approved or cancelled, a holiday added or removed for each person on that calendar) queues `hr.time_changed {
  organizationId, personId, from, to }` in its own transaction. The user-less worker rebuilds draft and proposed months
  in range; for a confirmed, paying or closed month it recomputes that person with current facts against the confirmed
  snapshot and writes the difference per (route, currency), minus earlier `time` rows citing that month, as one `agreed`
  ledger row ("Time correction for YYYY-MM") in the first period from now whose month is absent, draft or proposed,
  locked `FOR UPDATE`. A re-run writes nothing; a recompute that fails validation is audited
  `hr.time_reconcile_failed` instead of failing the job. A confirmed month is never changed.

### 6. The HR agent (D-07, D-32, PD-27)

- **The tool set is thirteen tools:** ADR-0054's eleven plus `ocw_hr_time` (a day, a week or a month of hours) and
  `ocw_hr_absences` (balances and requests), read-only, with contracts in
  `packages/contracts/src/hr-agent-channel.ts`, the plugin mirror and its parity test, registration, manifest, tool
  guard, the turn-scoped list, the fake cell and the container smoke. They are offered only to the organization's HR
  agent; the 07.19 lock keeps web, keys, connectors, MCP, sandbox, browser, Work Zone, memory, consults and long tasks
  away from it, and its 16 HR calls per turn stay apart from the cap of 8.
- **Three new `ocw_hr_propose` kinds** parsed by the API: `time.correct` (a card the person or, for someone else, the
  rules of § 2 decide), `absence.request` (own only, no `personId`; the person confirms its card, `hr.absence_request`)
  and `absence.decide` (`{ absenceId }`; the card carries the decision).
- **The audience rule is unchanged and server-side:** every route re-decides as the turn's human; a member naming
  someone else gets `manager_only`; personal data only in a 1:1 DM with its owner or a manager; anywhere else counts
  only. Answers are the server's own text ("Total 15 h 58 min of 40 h expected.", "Vacation: 19 days left, 2 days
  requested."); the agent is told never to add up hours or days.

### 7. The panel (D-06, D-33, PD-25)

- HR tabs read **Month, People, Time, Absences, Settings, My HR**. **Time:** a week grid (people × Mon–Sun, the
  server's worked time per cell, red "Missing out", amber anomalies, grey leave and holidays, green live session,
  Corrected and Review tags, a Total column, week navigator and filters); a cell opens the day sheet in manager mode
  (Punches, History, Correct with a reason, Approve/Reject). **Absences:** requests with Approve/Reject and a month team
  calendar. **My HR** gains **My time** (today, the week, days left open with a one-tap Fix, recent entries, fixes
  waiting) and **My time off** (balance cards, Request time off with a live "3 working days · 19 left after this" from
  the server's preview and an overlap warning). **Settings** gains the Time card (thresholds, check time, break types),
  the workers channel, the clock start date, working weeks, person zones, weekly hours, calendars with paste and
  time-off policies with Not set impossible to miss.
- Old-school friendly as in ADR-0054: visible labels, colours always with text, 44 px targets on phones, both themes,
  no sideways scroll at 390 px. Hooks per surface; the browser computes no total it shows.

### 8. Storage, access and audit (D-35, PD-24)

- **Seven tables** in one additive migration (`20261208001641_hr_time`): `hr_time_events`, `hr_time_corrections`,
  `hr_absences`, `hr_absence_types`, `hr_absence_policies`, `hr_calendars`, `hr_holidays`, plus optional columns on
  settings, groups, people and terms. Every row carries `organization_id` (tenant policies apply); restrictive
  policies let a person read only their own rows, everything else needs the HR lens; writes go through the API.
  `rls-isolation.int.test.ts` covers them across tenants.
- **Audit** under `hr.*` with ids, kinds and codes only (`hr.clock_recorded { personId, kind }`,
  `hr.correction_requested`, `hr.correction_confirmed`, `hr.time_corrected { correctionId, personId, via }`,
  `hr.absence_requested`, `hr.absence_decided { absenceId, outcome }`, `hr.absence_cancelled`, `hr.policy_set`,
  `hr.calendar_changed`, `hr.workers_channel_set`, `hr.time_unposted { code }`, `hr.time_reconcile_failed`); never a
  time, date, reason, note or name (Semgrep `ocw.hr-amounts-in-audit`).
- **Decided in the code review (`07.20-REVIEW.md`, fixed before acceptance):**
  - *Every day is eventually settled.* The time tick sweeps confirmed months whose cutoff is before month end once the
    month is over (one recalculation per person, marked so it runs once); nothing after a cutoff is silently free.
  - *A person's clock starts* at the later of the organization's `clock_from` and their own `clock_start` (the day
    their account was first linked, set only by a database trigger; earlier if a manager recorded days before).
  - *Absences, holidays and unpaid leave count without `clock_from`*: only clock-derived effects wait for it.
  - *One price per day.* A missed day and an unpaid day cost the same: amount ÷ the month's scheduled working days
    minus the person's calendar holidays; the time policy and amount are decided per day from the terms in force.
  - *Corrections stay honest:* only the requester (or the person, for a job proposal) withdraws a pending correction,
    enforced in the API and the database guard; a correction never overlaps the neighbouring day's sessions nor puts
    more than 48 h in a day; each event keeps the time zone it was recorded in, so a zone change never reinterprets
    past days; someone who has left cannot file new corrections or requests.
  - *Fair ticking:* the least recently ticked organizations go first.

## Consequences

- **What people get.** Everyone with an HR record clocks in from the rail, sees their day, week and open days, fixes a
  forgotten clock-out with a reason, and requests time off with the balance in front of them. The HR agent asks about a
  forgotten clock-out the next morning, asks the team only whether someone is around, and tells the managers. Managers
  see the week, every correction's history, the requests with their balance, and one morning digest.
- **History is structural.** Clock taps, corrections and absences are append-only facts guarded in the database; a
  pay-relevant change always has a second person; a confirmed month is corrected only by a later month's agreed line
  that names it. AGENTS.md's HR row cites this record, and CODEOWNERS covers the HR module, the agent's HR routes, the
  HR contracts, the HR tool contracts and the plugin's HR tools.
- **A one-time setting before clock data affects pay.** Until a manager sets the clock start date, the month is
  computed exactly as in 07.19 and no `no_entry` notice is raised. This is deliberate (PD-31) and stated in Settings.
- **Configuration, not code:** the HR agent's daily limit (300 turns by default, PD-24 of 07.19) and every threshold
  (deviation %, long day, long break, worked-day minimum, check time) are settings.
- **Known limits.**
  - Hourly vacation is valued at scheduled hours; the 3-month average is backlog (D-43).
  - The presence check uses the online set; an unreadable set counts as "maybe around" (only the managers are told).
  - One schedule per person (first group by id, or the terms' weekly hours); no shift patterns or rotating weeks.
  - Geofencing, kiosk or QR clock-in and photo clock-in are out of scope (an internal tool).
- **What 07.21 adds:** hire → invitation → profile collection, the chase on day 29 to payers and intermediaries only,
  recipients' "Did you receive …?" confirmations, and Excel import and export.

### Validation

By plan (07.20-01 … 07.20-19, `07.20-VALIDATION.md`): contracts unit and fast-check property tests for `deriveDay`,
dates and weekdays, corrections, balances, working days, the paste parser and the engine with time (including the
golden 07.19 snapshot); `hr-time-schema.int.test.ts` and `rls-isolation.int.test.ts` on real PostgreSQL for the seven
tables, the guards, `hr_needs_manager`, append-only revokes and cross-tenant isolation; HR module integration suites
(clock, corrections, absences, policies, calendars, settings, the loader and reconciliation, the tick, the follow-up,
the digest, the week) and the agent-channel suites for the two tools and three propose kinds in 1:1 DMs; the plugin
parity test and the container smoke; web static-markup tests; and the CI-only e2e `e2e/tests/hr-time.spec.ts` (the
clock in the rail and the phone menu, a meal break, the other tab, a missing clock-out the person fixes with a reason
and its history, time off from allowance to approval) with 13 review screenshots `0720-*` at 390 and 1440 px in both
themes. No test uses the real network, a real login or a metered API; names, dates and amounts in fixtures are
fictional. The owner reviews the `0720-*` screenshots.
