# HR area — design

Status: approved by the owner on 2026-12-07 (proposal + corrections). Phases 07.19, 07.20, 07.21.

All names and figures below are fictional. The design is general (any organization) with a preset tuned for the
first organization that uses it ("preset A").

## 1. What it is

An internal HR area where a dedicated **HR agent** runs the day-to-day work: it knows each person's pay terms, computes
the month with deterministic tools, tells each payer what to send, chases what is missing and answers each person about
their own pay, time and vacations. People confirm; the agent never decides money on its own.

It is **not** a compliance or payroll-tax product: no income tax, no social security, no bank or SEPA integration. The
system says *how much* each person gets for a month, through *which route*, and records who paid whom and when.

## 2. Principles

1. **The agent proposes, a person confirms.** Every write that changes money, terms or someone's record is a proposal
   card (ADR-0020) decided by one audited server call. Corrections to one's own clock-ins are confirmed by that person.
2. **No arithmetic in the model.** All amounts come from a pure calculation engine (`@ocw/contracts` `hr/engine`),
   exposed to the agent as tools. The agent quotes tool results and their breakdowns; it never computes.
3. **Money is integer minor units with a currency.** One rounding rule (half-up to the currency's minor unit, applied
   once per line). Never sum across currencies or stages.
4. **Facts are effective-dated and append-only.** Terms, rules, ledger lines and clock corrections are never updated in
   place; a change is a new row with `effective_from` (or a correction row pointing at what it corrects).
5. **A closed month never changes.** Later adjustments go into the next open month as an `adjustment` line citing the
   month it corrects. Each month keeps the engine's input snapshot so it can be recomputed bit-for-bit.
6. **Least privilege.** HR managers (grain `hr.manage`, delegable) see everything; route operators see only their
   route's payouts; each person sees only their own record. Enforced by RLS and by the agent-channel audience rule:
   personal HR data only in a 1:1 DM with the person it belongs to (or with an HR manager).
7. **Every sensitive action is audited** (`hr.*` audit actions; audit never carries amounts or personal fields).

## 3. Domain model

| Entity | Meaning | Notes |
| --- | --- | --- |
| `hr_people` | A person the company pays, **with or without** a workspace account | stable id; `user_id` nullable; status `onboarding/active/left`; start/end dates; notes |
| `hr_person_profile` | Personal data collected at onboarding (legal name, ID document, address, country, phone, birth date, emergency contact; field list configurable per org) | readable by the person and HR managers only |
| `hr_groups` | A set of people that share defaults (route, time policy, calendar, currency, ladder) | e.g. "LatAm team", "Spain" |
| `hr_pay_routes` | How money reaches people | `direct` (payer pays each person), `via_intermediary` (payer sends one aggregate to an intermediary who pays each person), `invoice` (the person invoices; no calculation) |
| `hr_terms` | Effective-dated pay terms of a person (optional: not everyone has them) | basis `monthly/daily/hourly/per_unit/invoice`, amount, currency, route, group, what is paid (vacations, holidays), time policy override |
| `hr_progression_rules` | Raise rules attached to a person or a group | step `after N months from start → amount`, `every N months +amount`, `on date → amount`; `requires_approval` |
| `hr_ledger` | Append-only money facts per person and month | kind `base/adjustment/bonus/deduction/invoice/carryover`, stage, amount minor, currency, source, evidence ref |
| `hr_months` | One pay period per organization | `open → proposed → confirmed → funding → distributing → closed`; input snapshot + hash |
| `hr_fx_rates` | Rates used | pair, rate (decimal string), source, fetched at, rate date, raw payload |
| `hr_fundings` | One aggregate transfer payer → intermediary for a route and month | amount in funding currency, fx rate id, commission, sent by/at, received amount/at |
| `hr_payouts` | One payment to one person for a month | amount/currency, paid by/at, recipient confirmation |
| `hr_time_entries` (07.20) | Clock-in / break / clock-out events | per person, device-independent, timezone of the person |
| `hr_time_corrections` (07.20) | Append-only log of every change to time data | who, when, before, after, reason, via (panel/agent) |
| `hr_absences` (07.20) | Vacation, sick, personal, unpaid | approved by HR manager; balance from policy |
| `hr_calendars` (07.20) | Holidays per group/country | |
| `hr_questions` | Open questions the agent asked (config gaps, missing clock-out) | owner, due, escalation |

**Stages of an amount** (never summed across): `agreed` (terms) → `accrued` (engine result for the month) →
`confirmed` (month confirmed) → `funded` (aggregate sent to the intermediary) → `paid` (payout marked) →
`received` (the person confirmed). Each stage is its own column or row, never an overwritten value.

## 4. Calculation engine (pure, deterministic)

Input: the person's effective terms for each day of the period, rules, calendar, absences, time data, ledger
adjustments. Output: lines with amount, currency and a human breakdown (`"22 days × 70.00 EUR"`,
`"54 h × 3.00 + 58 h × 5.00 USD"`), plus anomalies.

- **monthly**: full amount; a mid-month change of terms prorates by calendar days of each segment (preset A: calendar
  days; configurable: calendar days or working days).
- **daily**: worked days × rate; paid vacations and holidays count if the terms say so; a missed working day without an
  approved absence is a deduction (`time policy = deduct`).
- **hourly**: hours from closed clock entries × rate; vacation hours valued at the average of the last 3 months'
  hours (configurable).
- **per_unit**: units × rate (+ optional per-km amount), units entered by the agent or a manager with evidence.
- **invoice**: no calculation; the month line is the invoice amount entered by a manager (or proposed by the agent from
  an attached invoice and confirmed).
- **Time policy `monitor`** (preset A, LatAm group): pay does not depend on clock data; the engine only emits anomalies
  (hours over/under the expected week by a threshold, unclosed days, days without any entry).
- **Progression**: the engine reports which step applies on each day and flags a *due* step; when a rule has
  `requires_approval`, the step is not applied until a manager confirms the proposal (preset A: the jump to the top
  level requires explicit approval).
- **FX**: `convert(amountMinor, from, to, rate)` with the rate frozen for the month; commission per route
  (`percent` and/or `fixed`, preset A: 0.5 % of the counter-value) reported as its own line, never mixed into pay.

Tools offered to the agent (all call the engine or read stored facts; none computes in the model):
`hr_me`, `hr_person`, `hr_people`, `hr_month`, `hr_history`, `hr_calc_period`, `hr_simulate`, `hr_vacation_balance`,
`hr_convert`, `hr_fx_rate`, `hr_compare`, `hr_propose` (terms, rules, person, adjustment, invoice amount, month
confirm), `hr_ask` (open a question to a person), `hr_notify`.

## 5. FX source

Per route: `airwallex` (server fetch of the public live-rate JSON through `lib/egress.ts`; the pair it returns is
inverted when needed), `ecb` (daily reference rates, public XML) or `manual` (a manager or the agent enters it with an
evidence link; agent-entered rates are proposals). The fetched payload, source and rate date are stored; the month
freezes the rate it used. If the source fails, the agent asks the funding payer for the rate instead of guessing.

## 6. The month, step by step (preset A)

Calendar: compute on day 24 (configurable "calc day"), pay by 28 ("pay-by day"), chase on 29 at 09:00 Europe/Madrid.

1. **Day 24, 09:00.** A job builds the month: engine per person, FX for each foreign-currency route, commission,
   anomalies, due progression steps, people without terms. The agent posts **one message** to the HR managers with the
   totals per route, what needs attention, and a single **Confirm month** button (plus "Open in panel"). Questions it
   cannot answer itself go out as `hr_questions` first ("Has X agreed a different amount this month?").
2. **Confirm month.** One audited call freezes the snapshot, writes `confirmed` ledger lines and opens the fundings
   and payouts. The panel shows the same numbers in a table per route with each line's breakdown and source.
3. **Funding (via intermediary).** The agent tells the route's payer: "Send 7,640.94 EUR to the provider:
   7,602.93 EUR counter-value of 8,264.50 USD at the Airwallex rate of 24 Jan 09:00 + 38.01 EUR commission". The payer
   marks it sent (card button or panel).
4. **Intermediary.** The agent tells the intermediary: "The payer sent you 7,640.94 EUR for January. Please send: A
   1,240.00 USD, B 910.00 USD, …". The intermediary confirms what they received and marks each payout individually
   (card with one row per person, or the panel's "My payouts" page). Direct routes skip step 3; the payer marks each
   payout.
5. **Recipients.** Each person with an account gets "Did you receive 1,240.00 USD for January?" **Yes / There is a
   problem**. ("Justificante" in the old procedure = proof of payment; here it is this confirmation, optionally with a
   receipt image attached.)
6. **Day 29, 09:00.** The agent chases unmarked payouts and unconfirmed receipts with the responsible person only (the
   payer or intermediary), never the team.
7. When every payout is paid, the month is `closed`.

## 7. Time tracking (07.20)

- **Everyone clocks in.** The Clock in control sits in the sidebar just above the user name: Start, Pause (break type:
  break, meal, personal), Resume, Stop; shows today's running time. Mobile: same control at the top of the menu sheet.
- **Corrections are a log.** Any change (missing clock-out, wrong time) is a row in `hr_time_corrections` with before,
  after, reason, who and how; the original entry stays. The person confirms their own correction; a manager can correct
  anyone's, always logged and visible to the person.
- **Unclosed day.** Next morning the agent asks the person in DM when they finished. No answer in 24 h → in the workers
  channel it asks "Has anyone seen X today? I have no clock-in" (presence only, never hours or pay) and tells the HR
  managers.
- **Policies.** `monitor` groups: anomalies only. `deduct` groups: missed days deducted (see engine).
- **Absences and vacations.** Requests by the person (to the agent or the panel), approved by a manager; balances from
  policy (days per year, accrual, carry-over); holiday calendars per group.

## 8. Channels and audiences

- **DM with the HR agent** (everyone): own pay, time, vacations, payouts. Managers: everything.
- **HR managers DM / channel**: month card, questions, anomalies.
- **Workers channel** (created by the preset, HR agent is a member): notices only. HR tools return only non-personal
  data in any audience that is not a 1:1 DM with the data's owner or a manager; this is enforced server-side, not by
  the prompt.

## 9. Onboarding (07.21)

A manager tells the agent "X joins on 1 Feb in group LatAm, normal ladder, route provider". The agent proposes the
person (card). On confirm it creates the `hr_people` row and a workspace invitation. When X accepts, the account is
linked and the agent DMs X to collect the profile fields; X confirms a summary card; the HR managers are notified with
what is complete and what is missing. People without accounts (invoice externals) are created without invitation.

## 10. Panel (web, `/hr`)

Old-school friendly: one top-level area, tabs, plain tables, one primary button per screen, explicit labels, no hidden
gestures. Everyone sees **My HR** (own record, time, absences, payments). Managers also see:

- **Today**: who is working now, open questions, anomalies, what is due.
- **Month**: the pay run table per route, line breakdowns, single Confirm, then funding and payouts progress.
- **People**: directory with group filters; person page with tabs Profile, Terms (history), Time, Absences, Payments,
  Log.
- **Time** (07.20): team week grid, unclosed days, corrections log.
- **Absences** (07.20): team calendar and requests.
- **Settings**: groups, routes (payer, intermediary, currencies, FX source, commission), days (calc, pay-by, chase),
  calendars, onboarding fields.

Route operators see **My payouts** only.

## 11. Agent

A platform HR persona (template) created per organization on first enable, default model the latest Opus the
organization can use (`claude-opus-5-5`), falling back to the organization default. It is a normal agent (ADR-0020):
identity, memberships, audit. Its tools are the `ocw_hr_*` family decided in `agent-channel/hr*.ts` through the same
turn policy as every other family.

## 12. Configuration and presets

Everything above is configuration: groups, routes, days, FX source, commission, time policies, vacation policy,
onboarding fields. **Preset A** sets: groups "LatAm" (monthly USD, monitor, route via provider, Airwallex, 0.5 %) and
"Spain" (daily EUR, deduct, direct); ladder Trial → Apprentice → Worker → Expert with the top step requiring approval;
calc 24, pay-by 28, chase 29 09:00 Europe/Madrid.

## 13. Delivery

- **07.19 HR core and the month**: schema + RLS, engine, routes, FX, terms/rules/ledger, month build + single confirm,
  fundings and payouts, HR persona and admin tools, panel Month / People / Settings / My payouts / My HR (pay part),
  history import of terms.
- **07.20 Time and absences**: clock-in control, entries and corrections log, unclosed-day flow and workers channel,
  absences and balances, calendars, monitor/deduct feeding the engine, employee self-service tools.
- **07.21 Onboarding and agenda**: hire → invite → profile collection, scheduled agenda (calc/pay-by/chase), recipient
  confirmations, Excel export, progression-due proposals.

## 14. Fit with the codebase

- **Contracts:** `packages/contracts/src/hr/` (schemas, engine, money, fx); grains `hr.read` (My HR, everyone),
  `hr.manage` (delegable, `team` surface, in `ADMIN` only), `hr.payout` is not a grain: route operators are rows on
  `hr_pay_routes`; module `hr` in `MODULE_CATALOG` (`entry: "hr.read"`, `patterns: ["hr.*"]`).
- **DB:** new `app.hr_*` tables with `organization_id` (automatic tenant RLS) plus restrictive policies: a person reads
  only their own rows unless they hold `hr.manage`; operators read only their routes' payouts. Append-only tables get
  UPDATE/DELETE revoked. Fixtures in `rls-isolation.int.test.ts` `seedOrg()`.
- **API:** module `apps/api/src/modules/hr/` (service, routes `/api/v1/hr/*`, approval kinds with
  `mode: "server_apply"`, card kind `hr`), FX fetch through `egressFor(env).fetch`.
- **Agent:** `ocw_hr_*` tools: names in `BUILTIN_TOOLS`, plugin manifest, `turn-scoped-tools.ts`, `tool-guard.ts`,
  the protocol mirror and parity test; routes in `agent-channel/hr.ts` gated by `agent_turns.tools`; offered in
  `turnPolicy()` only to the HR persona; personal data only when `isOneHumanDm` with the data's owner or a manager.
- **HR persona:** provisioned by the HR module when the module is first set up (no platform-seeded bots exist):
  `modelProvider: "anthropic", modelId: "claude-opus-5-5"` if `isModelAllowed`, else `DEFAULT_MODEL`.
- **Proactive messages:** `ensureAgentDm` + `postAgentMessageIn`; a scheduled card first posts its anchor message
  (approvals need `inReplyToMessageId`).
- **Schedule:** per-org row with day/time/timezone and `next_run_at`, a minute tick through a SECURITY DEFINER
  `due_hr_*` function, one tenant transaction per due org (pattern: `automation/runner.ts`).
- **Web:** `app/(app)/hr/*` with layout + tabs, hooks in `lib/hr-queries.ts`, plain accessible `<table>`s (no data-table
  dependency), nav item with `permission: "hr.read"`; clock control in `app-rail.tsx` between `NavList secondary` and
  `UserMenu`, honouring `collapsed`.
- **Invitations (07.21):** `createInvitation` from the identity module's public interface; onboarding DM enqueued from
  the accept handler after `member.joined`.
