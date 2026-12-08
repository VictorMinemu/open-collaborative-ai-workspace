# ADR-0054: HR area: agent-run pay cycle with a deterministic engine

## Status

Status: Accepted. **Date:** 2026-12-07. **Deciders:** Víctor Ruiz (Autofy Labs). Requested by the owner on 2026-12-07
(a proposal for an internal HR area, reviewed and corrected the same day) and decided under the owner's standing
autonomy grant. The decisions are D-01 … D-12 (the owner's) and D-20 … D-40 (implementation and research resolutions;
there is no D-13 … D-19) in `.planning/phases/07.19-hr-core-and-the-month/07.19-CONTEXT.md`, and the planner decisions
PD-01 … PD-27 in `07.19-01-PLAN.md` (the phase hub). The authoritative design is
`docs/superpowers/specs/2026-12-07-hr-area-design.md`. Recorded at the phase gate (plan 07.19-21, D-33) from what the
twenty earlier plans built; every name and figure below is fictional.

**Supersedes:** none. **Amends, without editing them:** [ADR-0023](0023-scoped-memory-files-and-approve-and-apply.md)'s approval
service (two additive, optional extension points, § 7) and [ADR-0020](0020-agent-personas-and-agent-cards.md)'s card
kinds (one platform-only kind, § 7). No accepted ADR is edited.

**Builds on:**

- [ADR-0020](0020-agent-personas-and-agent-cards.md): agents are users with identity and audit; typed cards whose
  decisions are one audited server call. The HR agent is an ordinary team agent; its cards are platform cards.
- [ADR-0023](0023-scoped-memory-files-and-approve-and-apply.md): one-use, hash-bound approvals applied by the `approval` module,
  never auto-approved. Month confirmation, every HR change the agent proposes and every payout or funding mark are
  approval requests of four new kinds.
- [ADR-0024](0024-module-access-per-unit.md): module `hr` is a catalog deny rule (`hr.*`), never a feature flag.
- [ADR-0028](0028-automations-and-job-scheduler.md): pg-boss, ids-only jobs, the Control Plane as the only scheduler,
  the minute tick over a SECURITY DEFINER `due_*` function with one tenant transaction per due organization.
- [ADR-0037](0037-bots-read-attachments.md): an invoice the agent reads from an attachment is read through
  `attachmentForTurn`; reading it taints the turn and the proposal.
- [ADR-0042](0042-long-running-bot-tasks.md): the shape of a platform tool family (names in `BUILTIN_TOOLS`, plugin
  mirror and parity test, server-side bounds, offered by `turnPolicy()` only where it applies).
- [ADR-0025](0025-per-member-connectors-keychain-and-agent-templates.md): every outbound call to a provider-chosen URL
  goes through `apps/api/src/lib/egress.ts`.

## Context

- **The owner's monthly procedure.** The first organization pays two kinds of people. A remote team is paid a fixed
  monthly amount in USD through a provider: on day 24 someone computes each person's exact USD, converts the total to
  EUR at the provider's rate, adds the provider's 0.5 % commission, and the company sends one EUR transfer to the
  provider's contact, who then pays each person in USD and says so. A local team is paid daily in EUR, directly, and a
  missed working day is deducted. Raises follow a ladder (Trial → Apprentice → Worker → Expert, the last step only by
  explicit decision). Externals invoice and have no terms at all. Everything is due by day 28 and chased on the 29th.
  Today this lives in spreadsheets and chat messages; mistakes are arithmetic, stale rates and forgotten payouts.
- **The owner asked for an agent to run it**, inside the workspace, with people confirming, and for a panel that an
  old-school manager can use. The agent must never invent a number.
- **Why not a payroll product.** Payroll suites solve tax, social security and bank execution per country, which this
  organization does not need from us and which no open-source self-hosted workspace can keep correct. What it needs is
  a record of who earns what under which terms, an exact monthly computation, a clear "who sends what to whom", and a
  trace of every payout. The area is therefore explicitly **not** a compliance product: no tax, no social security, no
  bank integration, no payment execution (CONTEXT domain).
- **What already exists** (D-12): approvals and cards, agent DMs and proactive posts (`ensureAgentDm`,
  `postAgentMessageIn`), attachments, the egress guard, pg-boss schedules, the resolver and module catalog. The HR area
  reuses each of them rather than adding a mechanism.

## Decision

### 1. Scope and people (D-01, D-02, D-03, D-12)

- Delivered in three phases: **07.19** (this record: data, engine, routes, FX, the month, fundings and payouts, the
  HR agent and the `/hr` panel), **07.20** (clock-in, absences, calendars) and **07.21** (onboarding, chase, recipient
  confirmations, Excel).
- **People are not accounts** (D-02): `hr_people.user_id` is nullable, so invoice externals and people paid in cash
  count. A person links to at most one member (unique per organization).
- **Terms are optional** (D-03): a person without terms is listed as such and the agent asks a manager; nothing is
  invented.
- **Everyone has My HR** (D-01, grain `hr.read`); the panel belongs to whoever holds `hr.manage`.

### 2. Data model and append-only facts (D-24, D-27, D-40, PD-07)

- **Fifteen `app.hr_*` tables** in one additive migration (`20261207174939_hr_core`): `hr_settings` (one per
  organization: HR agent, time zone, calc/chase day and time, FX deviation, preset, `next_run_at`, managers
  conversation), `hr_groups`, `hr_pay_routes`, `hr_people`, `hr_person_groups`, `hr_terms`, `hr_raise_rules`,
  `hr_monthly_inputs`, `hr_months`, `hr_ledger`, `hr_fx_rates`, `hr_fundings`, `hr_payouts`, `hr_questions`,
  `hr_proposals`. Every row carries `organization_id`, so the automatic tenant policies apply.
- **Append-only facts:** `UPDATE`, `DELETE` and `TRUNCATE` are revoked from `app` on `hr_terms`, `hr_raise_rules`,
  `hr_ledger` and `hr_fx_rates`. A change of terms is a new row with `effective_from` (or a row naming the row it
  `corrects`); a raise rule is superseded or disabled by another row.
- **Money in the database** (D-40, PD-02): `bigint` columns mapped to JS safe integers (minor units); rates are
  decimal strings checked by a constraint; currencies are ISO 4217 codes.
- **Stages are columns, never overwritten values** (PD-07): the ledger holds `agreed` (adjustments) and `confirmed`
  lines; funded, sent, received and paid live on `hr_fundings` / `hr_payouts` with who and when.
- **Months** (D-27): `draft → proposed → confirmed → paying → closed`. A month stores the canonical engine input
  snapshot, its sha256, `build_seq` and `confirmation_seq`. A month past `proposed` is never changed; a later
  correction is an adjustment in a later month that names the month it corrects (`correctsMonthId`).
- **One live payout per (month, person, route) and one live funding per (month, route)** (partial uniques on
  `status <> 'void'`), never a negative payout.

### 3. Access: grains, the module, the HR lens and RLS (D-01, D-25, D-37, D-40, PD-08, PD-09, PD-27)

- **Grains.** `hr.read` (surface `account`, held by every role, delegable) and `hr.manage` (surface `team`, in
  `ADMIN` only, delegable by rule) (PD-27). Route operators (payer, intermediary) are not a grain; they are columns on
  `hr_pay_routes`, snapshotted on each funding and payout.
- **Module `hr`** in `MODULE_CATALOG` (entry `hr.read`, pattern `hr.*`): turning it off is one deny row; the record is
  kept and comes back when it is on again.
- **HR managers** (D-25, D-37) are ordinary `hr.manage` user allow rules written from the Settings tab's "HR managers"
  card; only holders of `rule.manage` (admins) edit the list, so an HR manager cannot appoint another.
- **The HR lens** (D-40, PD-08). Restrictive policies on every HR table let a person read only their own rows (own
  `user_id`, or rows of the person whose user they are), operators read only their routes' fundings and payouts, and
  everything else needs the transaction setting `app.hr_lens = 'manage'`. Only `withHrLens` in
  `apps/api/src/modules/hr/access.ts` sets it, after the resolver allowed `hr.manage` for the transaction's own user in
  the same transaction, and it restores the previous value. `lens-confinement.test.ts` and the Semgrep rule
  `ocw.hr-lens-outside-access` fail any other writer. User-less transactions (jobs, the cell's tx0) pass the
  restrictive policies, so every HR read in an agent route runs as the turn's human.
- **Reads split from writes.** Read policies are `FOR SELECT`; writes are a separate `hr_manage_insert/update/delete`
  trio (user-less or lens). Operators may only `UPDATE` (mark) their fundings and payouts (`hr_operator_mark`).
- **Month progress without write access** (PD-09): `app.hr_month_progress(month_id)` (SECURITY DEFINER, tenant
  filtered) moves a month `confirmed → paying` on the first mark and `→ closed` when every live payout is paid, never
  backwards, so an operator's mark never needs to write `hr_months`. `app.hr_operator_month_periods` returns only
  `(id, period)` of the months an operator works on.

### 4. The engine and the money rules (D-20, D-21, D-22, D-23, D-06, PD-01, PD-02, PD-04, PD-05, PD-06)

- **Pure and in contracts** (D-20): `packages/contracts/src/hr/{money,schemas,engine,dates,fx,presets}.ts`.
  `computeMonth(input)` parses a strict, bounded `HrEngineInput` (`HR_ENGINE_VERSION = 1`) and returns lines,
  anomalies, due raise steps, people without terms and per-route totals. No I/O, no clock, no randomness: the same
  snapshot gives the same bytes.
- **Money** (D-21, D-40, PD-02): integer minor units with a closed ISO 4217 minor-unit table; parse and format with
  integer math only (no `Intl`, no float); BigInt exists only inside `money.ts` (exact rational `mulDivRound` /
  `roundRational`); rounding half away from zero (half-up for positive pay, symmetric for deductions), **once per
  line**; overflow past `Number.MAX_SAFE_INTEGER` throws. Totals are per currency and never summed across currencies
  or stages.
- **Bases** (D-22, D-23, PD-06): `monthly` (full, or prorated by calendar days of each terms segment), `daily` (worked
  days plus paid absence days), `hourly`, `per_unit` (with an optional per-km amount) and `invoice` (no calculation:
  the line is the invoice amount, D-06). Inputs are quantity entries with a date range, so the rate in force applies;
  products are summed exactly and rounded once. A time policy `monitor` ignores time inputs; `deduct` on a monthly
  basis turns missed days into a deduction line. In 07.19 time inputs are entered by a manager; 07.20 feeds clock
  data through the same input type.
- **Raises** (PD-04): a terms row is an absolute base; non-gated steps dated after it apply in date order
  (`after_months` / `on_date` set, `every_months` adds). A gated step (`requiresApproval`) is never applied by the
  engine: it is a due step and an attention item until a manager approves it, which appends an ordinary terms row
  carrying `fromRaiseRuleId` / `raiseStepOn` with the engine's amount.
- **People without terms** (PD-05) are paid only through an invoice route; otherwise they are in `withoutTerms` with a
  `no_terms` anomaly.
- **Breakdowns are rendered from the same numbers** and are quoted, never recomputed: `"1,240.00 USD monthly"`,
  `"10/31 days × 1,000.00 USD"`, `"22 days × 70.00 EUR"`, `"20 days × 70.00 + 2 paid vacation days × 70.00 EUR"`,
  `"54 h × 3.00 + 58 h × 5.00 USD"`, `"12 units × 25.00 + 340 km × 0.19 EUR"`, `"Invoice 1,200.00 EUR"`,
  `"2 missed days × 1,000.00 USD / 31 days"`, `"Adjustment for 2026-11: <reason>"`, the counter-value
  `"8,264.50 USD ÷ 1.087015 (EUR/USD, <label>) = 7,602.93 EUR"` and the commission
  `"0.5 % × 7,602.93 EUR = 38.01 EUR"`.
- **Tested exhaustively, not just by example** (PD-01): table tests in contracts and fast-check properties in
  `apps/api/src/modules/hr/{money,engine}.property.test.ts` (fast-check was already a devDependency of `@ocw/api`; no
  package was installed in the phase).

### 5. FX: sources, freezing, deviation, and the external API coverage decision (D-07, PD-03, PD-16, PD-22, PD-25, PD-26)

- **Sources per route** (D-07): `airwallex`, `ecb` or `manual`. **External API coverage is deliberately minimal:**
  only two read-only, unauthenticated endpoints are called, and nothing else of either provider:
  - Airwallex's public live rate `GET https://www.airwallex.com/api/fx/fxRate/liveRate?sellCcy=<pay>&buyCcy=<funding>`
    (undocumented; verified 2026-12-07). It answers `ccyPair` `EURUSD` meaning 1 EUR = rate USD; the base is the first
    three letters of `ccyPair`.
  - The ECB daily reference file `https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml` (1 EUR = rate X;
    `rateAt` = the cube date at 00:00 UTC, label "ECB reference rate, <date>", PD-25). A pair without EUR is refused
    before any request.
  - `manual`: a manager enters a rate with an https evidence link; an agent-entered rate is an `hr.change` proposal
    (`fx_rate.manual`, PD-26). Manual sources are never fetched.
  No account, API key, paid feed or trading API is used; adding another source is a new decision.
- **One fetch path.** `fetchFxQuote` in `hr/fx.ts` goes only through `egressFor(env).fetch` (https, 64 KB, 10 s, no
  redirects, private and metadata addresses refused); Semgrep fails a raw `fetch` in the HR module. Strict parsers live
  in contracts; a rate that is not a plain decimal with at most 12 decimals is refused, never rounded. Every failure is
  a code (`fx_unavailable`, `fx_invalid`, `fx_pair_unsupported`, …), never a guessed rate. The base URLs can be
  overridden only outside production (`OCW_HR_FX_AIRWALLEX_URL`, `OCW_HR_FX_ECB_URL`), so tests and e2e use a fake FX
  server and never the network.
- **Quotes are stored as the source gave them** (PD-03): payload, source and rate date in `hr_fx_rates`; USD → EUR
  divides by an EUR/USD rate; the route's pay total is converted once; the breakdown names the operation, never a
  rounded inverse.
- **Freezing and deviation** (PD-22): the month freezes the rate it used per (route, month); a rebuild reuses it. A new
  rate that jumps more than `hr_settings.fx_deviation_percent` (default 5) from the rate in use is stored without a
  month, audited `hr.fx_rate_refused` and is the failure `fx_deviation`.
- **When a rate is missing, ask, never guess** (D-07, PD-16): the agent asks the route's payer in their DM (one open
  question per month and route), the month shows "FX missing: <route> — payer asked", and a funding without a frozen
  rate at Confirm is `awaiting_rate` until a manager enters a manual rate; the payer is told then.

### 6. The month: schedule, one card, snapshot and hash, Confirm, Reopen (D-08, D-09, D-27, D-28, D-34, D-38, PD-10 … PD-13, PD-17)

- **Schedule** (D-28): `hr_settings.next_run_at` is computed in the organization's time zone from the calc day and
  time (preset A: day 24, 09:00 Europe/Madrid). A minute job `hr.tick` calls the SECURITY DEFINER
  `app.due_hr_orgs()`, and one tenant transaction per due organization creates the period's month and queues
  `hr.month_build`. **Build now** (manager) queues the same job (PD-11): the job is the only builder.
- **Build.** The user-less job loads the stored facts, freezes FX, runs `computeMonth`, stores the snapshot, its
  sha256 and `build_seq`, and moves the month to `proposed`. People loaded are those not onboarding, started by the
  period's end and not ended before its start.
- **One message** (D-09, D-34): the HR agent posts **one** platform card to the HR managers' conversation: totals per
  route (pay, funding with its rate and label), headcount, attention counts, **Confirm month**, **Not now** and
  **Open in panel**. The conversation is the configured managers channel, else a DM with the single manager, else one
  group of all managers with the HR agent (at most 8). When no card can be posted (no agent, no manager, too many
  managers, a refused post) the confirm request still exists without a card, the panel confirms it, and
  `hr.month_unposted` is audited with a code. The card is non-personal (PD-17): identical in a DM or a group.
- **Proactive posts run in jobs** (PD-10): the month card, the payer's FX question, funding and payout instructions
  and agent questions are posted from user-less job transactions (`hr.month_build`, `hr.notify`), never from a
  person's request transaction.
- **Confirm** (approval kind `hr.month_confirm`, hash `[month.id, period, snapshot_hash, build_seq]`, PD-12) is one
  audited call from the card or the panel: it writes `confirmed` ledger lines for the current `confirmation_seq` and
  opens the fundings and payouts. It refuses a person whose lines on one route are in two currencies or net negative.
  A rebuild closes the previous pending confirm as gone (`month_rebuilt`).
- **Reopen** (D-38, PD-13): a manager only, audited, and only while no funding or payout is marked (409
  `month_has_payments`). The confirmation's fundings and payouts become `void`, their pending marks close as gone
  (`month_reopened`), and the month is rebuilt (it passes through `draft` and the job takes it to `proposed` with a
  fresh card; D-38's "returns to proposed" is the state the rebuild reaches). The next Confirm writes
  `confirmation_seq + 1`; earlier ledger lines stay, and views read the current confirmation.
- **The calendar** (D-08): compute on the calc day, pay by the route's pay-by day (preset A: 28); the commission is
  its own line, never mixed into pay and never deducted from a person's amount; extras agreed in writing are next
  month's adjustments. The chase on day 29 to the payer or intermediary only, never the team, ships in 07.21.

### 7. Platform extension points this area added (D-26, D-34, D-39)

- **Four approval kinds**, `mode: "server_apply"`, registered like `automation/approval-kind.ts`: `hr.month_confirm`
  (§ 6), `hr.change` (§ 9), `hr.payout_mark` and `hr.funding_mark` (§ 8), the last two decided only by the row's
  snapshotted operator (`canDecide`).
- **`inReplyToMessageId` is optional in approval requests** (D-34, plan 08). `RequestApprovalInput.card.inReplyToMessageId`
  is forwarded to chat only when set, so a scheduled card is the single message and needs no anchor message first
  (the spec's anchor-first fallback is not built). Existing callers keep passing it; their behaviour is unchanged.
- **The `settled` hook on `ApprovalKind`** (plan 17). The approval service runs `apply` inside a savepoint that rolls
  back on `{ ok: false }`, so a kind that keeps its own state row could not record a failure. An optional
  `settled(tx, row, { deciderUserId })` runs in the decision transaction, outside apply's savepoint, after a decision
  leaves a request `denied` or `failed`. `hr.change` uses it to mark its `hr_proposals` row `denied` or `failed`. No
  other kind defines it; the approval suite is unchanged.
- **The `hr` card kind is platform-only** (D-26, D-39). `AgentCardKind` gains `hr`, excluded from `AgentCardInput`, so
  no agent can post or update one through the Agent Channel API; the approval service parses its own mirrors with the
  input widened to the platform kinds. `AgentCard.hr` (`AgentCardHrLink`: month, period, route, up to 60 rows of
  `funding_send` / `funding_receive` / `payout` with their mark request and hash, done/total, `canMark`, panel route)
  is filled by the `HrCards` provider per viewer (PD-23); a row's button calls the existing
  `POST /api/v1/approvals/:id/decision`. The database check `message_cards_kind_check` gains `'hr'`; the web renders it
  in `agent-card.tsx` with the funding and the payouts as separate lists.

### 8. Fundings and payouts: marks, cards, instructions and progress (D-05, D-35, D-39, PD-14, PD-15, PD-23)

- **Routes** (D-05): `direct` (the payer pays each person and marks each payout), `via_intermediary` (the payer sends
  ONE aggregate funding in the funding currency; the intermediary confirms receipt and pays and marks each person),
  `invoice` (no calculation, no FX).
- **Marks, not executions** (D-39, PD-14): one `hr.payout_mark` request per payout, decided by
  `hr_payouts.operator_user_id` (the intermediary on via routes, the payer on direct ones); a funding has a `send`
  stage (payer) and a `receive` stage (intermediary), and the stage and its operator are in the hash, so a stale send
  request never applies after sending. "There is a problem" with a note denies the open request, sets `problem`, tells
  the managers and opens a fresh request; a problem counts as marked. Mark requests live 60 days.
- **Who is told what, when** (PD-15): at Confirm a direct route's payer gets a payouts card; a via route's payer gets
  "Please send <total> EUR to <intermediary> for the <Month> pay run" with the counter-value, rate, source and time and
  the commission as separate amounts; when the payer marks it sent, the intermediary gets "Funding and payouts", which
  lists the funding to confirm and each person's payout apart. Every sentence is composed by the server from stored
  rows (`hr/notify.ts`), never by a model turn; there is no `ocw_hr_notify` tool (D-35).
- **One `hr` card per route step** (D-39, PD-23), posted in the operator's 1:1 DM with the HR agent and re-announced
  after a reopen; the panel's **My payouts** page shows the same rows and uses the same decision call.
- **`hr.notify` carries an optional month** (plan 17): `{ organizationId, monthId | null, routeId | null, step,
  questionId | null }`, because an agent question belongs to no month; the money steps return when it is null. The
  idempotency key is `hr:<monthId>:<routeId>:<step>:<confirmation_seq>`.
- **Progress** is read from `app.hr_month_progress`: per route "x of n paid", the funding's sent and received, and the
  month reads Paid (`closed`) when every live payout is paid.

### 9. The HR agent (D-10, D-29, D-30, D-35, D-36, PD-18, PD-19, PD-24, PD-26)

- **Provisioning** (D-10, D-29): `POST /api/v1/hr/setup` (a manager) creates one team agent named "HR" through
  `createTeamAgent`, on `anthropic/claude-opus-5-5` when `isModelAllowed`, else the organization's default bot model,
  else 409 `no_model`; it is stored in `hr_settings.agent_id`. Internet, memory, sandbox, browser and long tasks are
  off (PD-24); it answers mentions only. Its instructions (`hr/persona.ts`): never compute, always use the tools, quote
  breakdowns, ask managers about gaps, never reveal one person's data to another.
- **Eleven tools** (D-30): `ocw_hr_me`, `ocw_hr_people`, `ocw_hr_person`, `ocw_hr_month`, `ocw_hr_history`,
  `ocw_hr_calc`, `ocw_hr_simulate`, `ocw_hr_convert`, `ocw_hr_fx_rate`, `ocw_hr_propose`, `ocw_hr_ask`, with contracts in
  `packages/contracts/src/hr-agent-channel.ts`, the plugin mirror and its parity test, and routes in
  `apps/api/src/modules/agent-channel/hr.ts`. `turnPolicy()` offers them only when the turn's agent is the
  organization's HR agent, on mention or reply turns. The model computes nothing: `calc` and `simulate` run
  `computeMonth`, `convert` and `fx_rate` use `convertMinor` on stored quotes, and `simulate` writes nothing.
- **Bounds** (PD-19): HR calls are not counted in the 8 tool calls per turn; the API allows 16 per turn and `ask` 2,
  and refuses `ask` on a tainted turn.
- **The audience rule, decided server-side** (D-30, D-36): every route re-decides as the turn's human. A member sees
  only their own record; a manager sees everyone. Personal HR data is answered only when the turn's own conversation is
  a 1:1 DM (`isOneHumanDm`; a thread inside a DM is not one) with the data's owner or a manager. Anywhere else the
  tools return non-personal data only (counts, the card's summary) or `personal_dm_only` with
  "Personal HR data is only shared in a private chat with the HR agent." The prompt is not the control.
- **The agent proposes, a person confirms** (PD-18, PD-26): `ocw_hr_propose` sends a bounded opaque `change` (8 KB);
  the API parses `HrChange` (13 kinds: person, group, route, terms, raise rule, raise step approval, inputs, invoice
  amount, adjustment, manual FX rate) and stores the parsed payload in `hr_proposals`. The `hr.change` card is
  server-composed; Confirm applies the stored payload, bound by `[proposal.id, kind, canonicalHash(payload),
  person_id, tainted]`. A proposal from a tainted turn (or one citing an attachment) carries a warning. The model's
  free-text `note` is neither stored nor shown.
- **Questions** (`ocw_hr_ask`): a manager's agent may ask a member with an active account, in that member's DM with
  the HR agent, posted by `hr.notify`.

### 10. The panel (D-11, D-31, PD-20, PD-21)

- `/hr` in the web app (`app/(app)/hr/`), nav item `permission: "hr.read"`, tabs **Month**, **People**, **Settings**
  for managers, **My HR** for everyone and **My payouts** for route operators; hooks only in `lib/hr-queries.ts`
  (PD-20). Before setup a manager lands on Settings with the one-click setup.
- Patterns from the competitor research (D-11): a pay run with a status stepper, a KPI strip, one table per route with
  subtotals, expandable breakdowns and sources, "vs last month", attention items each with one fix, and a sticky
  footer with ONE primary **Confirm month** that opens a dialog naming the period, headcount and totals; a funding and
  payouts progress card per route; an effective-dated terms timeline with corrections; self-service My HR with "Ask the
  HR agent". The browser adds no money: every total comes from the API.
- Old-school friendly: visible labels, plain accessible `<table>`s (no data-table dependency), 44 px targets on phones,
  both themes, no sideways scroll at 390 px.

### 11. Preset A is configuration only (D-04, D-08, D-32)

`HR_PRESET_A` sets the time zone, calc day 24 09:00, chase day 29 09:00, FX deviation 5; groups "LatAm" (monitor, USD,
ladder Trial → Apprentice → Worker → Expert with only Expert gated) and "Spain" (deduct, EUR); routes "Provider"
(via intermediary, pay USD, fund EUR, Airwallex, commission 0.5 %, pay by 28) and "Spain direct" (direct, EUR, pay by
28). It holds no amount, person, payer or intermediary: a test walks the object and fails on any such key. Setup
applies it only to an organization with no groups and no routes. Any organization can define its own groups and
routes instead.

### 12. Audit (principle 12)

Every write is audited under `hr.*` (`hr.setup`, `hr.person_created`, `hr.terms_added`, `hr.month_build_started`,
`hr.month_confirmed`, `hr.month_reopened`, `hr.payout_marked`, `hr.funding_marked`, `hr.fx_rate_manual`,
`hr.change_proposed`, `hr.change_applied`, `hr.question_asked`, …) with ids, codes and field names only. The Semgrep
rule `ocw.hr-amounts-in-audit` fails amounts, rates, names, notes, breakdowns, reasons or questions in HR audit
metadata.

## Consequences

- **What people get.** On day 24 the HR managers receive one card with the month's totals per route and one Confirm.
  The payer is told exactly what to send and why (counter-value, rate, source, time, commission apart); the
  intermediary is told what arrived and whom to pay; every payout is marked by the person who made it; the month
  reads Paid when the last payout is marked. Every member sees their own terms and payments in My HR and can ask the HR
  agent in a private chat.
- **Arithmetic is out of the model and out of the browser.** One engine computes, and agents and the panel quote it.
  A month can be recomputed bit for bit from its stored snapshot.
- **Privacy is structural.** RLS plus the lens decide who reads what; the agent's audience rule is server-side; audit
  carries no amounts or names. AGENTS.md's "HR (agent-run pay cycle)" row and CODEOWNERS on `apps/api/src/modules/hr/`,
  `apps/api/src/modules/agent-channel/hr.ts` and `packages/contracts/src/hr/` keep later changes from weakening the
  lens or the audience rule unnoticed.
- **Known limits.**
  - **FX is one rate per currency pair per month** (plan 11). The engine picks a quote by pair (the latest `rateAt`),
    not by route: two routes on the same pair with different frozen rates in one month (for example a manual rate on
    one of them) both use the later one. Fixing it needs a per-route `quoteId` in the engine input. No preset has two
    routes on one pair.
  - **The Airwallex endpoint is undocumented** and may change or disappear; the failure path (ask the payer, manual
    rate with evidence) is the mitigation, never a guess.
  - The FX fetch runs inside the build job's transaction (bounded: 10 s, 64 KB, once per route and month).
  - A step card lists at most 60 rows; the panel and My payouts list all of them.
  - Payouts on a via route are not gated on the funding receipt; the card asks to confirm receipt first.
  - The HR DM needs the Bots module on; with it off, "Ask the HR agent" is a plain sentence and the panel still works.
  - The month card in a group of managers is capped at 8 managers; beyond that the panel confirms.
- **What 07.20 adds:** clock-in and the corrections log, unclosed days and the workers channel, absences and balances,
  calendars, and clock data feeding the engine through the same input type (`monitor` / `deduct`).
- **What 07.21 adds:** hire → invitation → profile collection, the chase on day 29 to payers and intermediaries only,
  recipients' "Did you receive …?" confirmations, Excel import and export, and progression-due proposals.

### Validation

By plan (07.19-01 … 07.19-21): contracts unit and property tests for money, schemas, presets, engine, FX parsers and
tool contracts; `hr-schema.int.test.ts` and `rls-isolation.int.test.ts` on real PostgreSQL for storage, policies,
append-only revokes, the two functions and cross-tenant isolation; HR module integration tests (access, setup, config,
managers, me, month, month races, FX store, full month, tick, payouts, progress, change) and the agent-channel suites
(`hr.int.test.ts`, `hr-audience.int.test.ts`, `hr-write.int.test.ts`); the plugin parity test; web component tests; the
lens confinement test and Semgrep rules; and the CI-only e2e `e2e/tests/hr-month.spec.ts` (setup with preset A, Build,
one card, Confirm, the payer's instruction, the intermediary's card, marks, Paid, My HR, and 403/404 on another
person's record; axe in both themes, 44 px targets, no sideways scroll) with review screenshots `0719-hr-*` at 390 and
1440 px in both themes (PD-21: one period per Playwright project). No test uses the real network, a real login or a
metered API; names and amounts in fixtures are fictional. The owner reviews the `0719-*` screenshots.
