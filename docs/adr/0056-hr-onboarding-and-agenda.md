# ADR-0056: HR onboarding and agenda: invitations linked by id, confirmed profiles, a private chase, receipts and Excel

## Status

Status: Accepted. **Date:** 2026-12-08. **Deciders:** Víctor Ruiz (Autofy Labs). Requested by the owner on 2026-12-07
(answers and corrections on the HR proposal) and decided under the owner's standing autonomy grant. The decisions are
D-01 … D-07 (the owner's), D-20 … D-30 (implementation) and D-40 … D-45 (research resolutions; there is no D-08 … D-19
or D-31 … D-39) in `.planning/phases/07.21-hr-onboarding-and-agenda/07.21-CONTEXT.md`, and the planner decisions
PD-01 … PD-17 in `07.21-01-PLAN.md` (the phase hub). The authoritative design is
`docs/superpowers/specs/2026-12-07-hr-area-design.md` (sections 6, 9 and 10). Recorded at the phase gate (plan
07.21-18, D-29) from what the seventeen earlier plans and the code review (`07.21-REVIEW.md`, "Fixes applied") built;
every name, date and figure below is fictional.

**Supersedes:** none. **Amends by addition, without editing them:** [ADR-0054](0054-hr-area-agent-run-pay-cycle.md)
and [ADR-0055](0055-hr-time-and-absences.md). The 07.19 engine, lens, audience rule, month card, Confirm and Reopen,
and the 07.20 clock, corrections, absences and time in the month stand as recorded there; this record adds the people's
way in (hire, invitation, profile), the month's agenda, receipts and Excel next to them. No accepted ADR is edited.

**Builds on:**

- [ADR-0054](0054-hr-area-agent-run-pay-cycle.md): module `hr`, grains `hr.read` / `hr.manage`, the HR lens set only in
  `hr/access.ts`, append-only facts, the pure engine in `@ocw/contracts` `hr/`, `hr.change` proposals a manager
  confirms, fundings and payouts marked by their operators, the HR agent decided as the turn's human with personal
  data only in a 1:1 DM, `summaryAudience` (WR-05) for the managers' conversation.
- [ADR-0055](0055-hr-time-and-absences.md): the 15-minute `hr.time_tick` with its settings lock and fair ordering, the
  `hr.time_notify` step table, "nobody decides their own pay-relevant item" and case-insensitive own-record ids.
- [ADR-0020](0020-agent-personas-and-agent-cards.md): the HR agent is an ordinary team agent; its cards are platform
  cards whose decision is one audited server call.
- [ADR-0023](0023-scoped-memory-files-and-approve-and-apply.md): one-use, hash-bound approvals applied by the
  `approval` module, never auto-approved. Profiles and receipts add two approval kinds (`hr.profile_confirm`,
  `hr.payout_receipt`).
- [ADR-0028](0028-automations-and-job-scheduler.md): pg-boss, ids-only jobs, the Control Plane as the only scheduler.
- [ADR-0037](0037-bots-read-attachments.md): uploads arrive through the attachments pipeline (sniffed type, size cap,
  purge state); the import reads the manager's own upload, never another person's.
- [ADR-0042](0042-long-running-bot-tasks.md): the shape of a platform tool family (names in `BUILTIN_TOOLS`, the plugin
  mirror and parity test, server-side bounds, offered by `turnPolicy()` only where it applies).

## Context

- **The owner's hire procedure** (D-01): a manager says "Lina Sol joins on 1 Feb in group Design, normal ladder, paid
  directly" and the rest should happen by itself: the person exists, gets an invitation, and once signed up is asked
  for the details HR needs (legal name, ID number, address …), which they confirm. The managers are told what is
  complete. Bank or transfer details are not needed: the payers handle the transfer (D-02). People paid by invoice
  without an account never get an invitation or a profile message (D-06).
- **The day-29 chase** (D-03, D-44): in the owner's old procedure someone checked on day 29 at 09:00 who had not yet
  sent or confirmed a payment and reminded **them**, never the whole team.
- **"Justificantes"** (D-04): the owner used to collect proof of payment. The owner did not ask for a document flow;
  what matters is that each recipient says whether the money arrived. It became a receipt confirmation: "Did you
  receive 950.00 USD for January?" **Yes / There is a problem**, with an optional image of the receipt.
- **The previous spreadsheet** (D-05): history lived in a workbook with a people sheet (one row per person) and a
  monthly detail sheet (one row per person × month × concept). It must come in through a preview a person checks, and
  any month must go out as Excel. No real column names or data are in the repository.
- **Every write stays a proposal a person confirms** (D-07); the HR agent runs the conversation with deterministic tools.

## Decision

### 1. Hires and invitations (D-01, D-06, D-20, D-43, D-45, PD-02 … PD-05)

- **`person.hire`** is a new `hr.change` kind the HR agent proposes through `ocw_hr_propose`: `{ person: { displayName,
  startDate, groupIds, timeZone?, notes? }, email | null, invite (default true), terms | null }`. Its card ("Add Lina
  Sol (starts 1 Feb 2027)") lists groups, the email, "Invitation: yes" or "no — no account (external)", and the terms.
  `invite` without an email is refused (`invite_needs_email`).
- **Confirm** creates an `active` person with the start date (the build skips `onboarding`, D-45), the groups and the
  optional first terms, audited `hr.person_hired { personId, invite }`. Onboarding progress (invitation state, linked,
  profile state) is tracked apart from `status` (PD-06). The email lives only in the proposal payload (managers only)
  and in identity's invitation, never in `hr_people`, audit or logs.
- **The invitation is a durable job, decided for the inviter.** With `invite` and an email, the apply transaction
  enqueues `hr.onboarding_notify { step: invite }`. The user-less step decides `invitation.create` for the confirming
  manager with role **`standard`** through the resolver (`invitationResource`), plus `invitation.revoke` when someone
  else's pending invitation for that address would be refreshed. Refused → no invitation, `invite_issue = not_allowed`,
  the manager is told, and anyone who holds `hr.manage` and `invitation.create` sees **Invite** in People (D-43). The
  role is always `standard`. The job calls identity's exported `createInvitationService` on the auth plane outside any
  HR savepoint; a rerun skips a pending unexpired invitation and refreshes an expired one in place (same id). An
  address that is already a member is recorded as `already_member`.
- **Integrity of the stored invitation** (code review WR-07, WR-10): another person's pending invitation for the same
  address is refused `invitation_taken`; storing locks the person row and checks it is unchanged (`invite_changed`); a
  new invitation that could not be stored is revoked. A person who becomes `left` with an invitation and no account has
  it revoked (`hr.onboarding_notify { step: revoke_invite }`, audited `hr.invite_revoked`).
- **Link only by invitation id** (PD-04): identity's accept route enqueues `hr.onboarding_start { organizationId,
  invitationId, userId }` inside the `member.joined` transaction (identity reads no HR table). The handler runs one
  `UPDATE … SET user_id WHERE invitation_id = $1 AND user_id IS NULL AND status <> 'left' RETURNING id`; never by name
  or email. A user already linked elsewhere is audited `hr.person_link_failed { code: already_linked }` and the managers
  link by hand. Success is audited `hr.person_linked { personId, via: "invitation" }`.
- **The link never enters a chat message** (PD-05): the HR agent's model reads the DM. The decider's message names the
  person, the expiry and a same-origin pointer to HR › People › the person, where managers see the link with **Copy**
  and, when the organization's SMTP is configured (`OCW_SMTP_URL`, `createMailer(env)`), **Email it** (the body is
  never logged; audited `hr.invite_emailed { personId }`). This is D-20's "card shows the link" with the link kept out
  of model context.
- **From People** (plan 12): Invite, Resend and Email it reuse the same decision; a route refusal is 403 `not_allowed`
  and stores nothing; `already_invited` while one is pending; Resend without a stored invitation answers
  `email_required` because the HR record never stores the address.

### 2. Profiles (D-02, D-21, D-22, PD-06 … PD-08)

- **Fields per organization** in `hr_settings.profile_fields` (at most 20; kind `text`, `date`, `country`, `phone`,
  `textarea`; required or not). Preset A seeds seven: full legal name, ID document number, address, country, phone,
  birth date, emergency contact (optional). No bank or IBAN field (D-02). Keys match `^[a-z][a-z0-9_]{1,31}$` and refuse
  `Object.prototype` names (WR-08); values are read only through `profileValueOf` (own string properties). A stored list
  that does not parse reads as no fields.
- **Append-only versions** in `app.hr_person_profile` (`via panel | agent | manager | import`, `proposed | confirmed`);
  the current profile is the latest confirmed version. Pure validation, completeness and the missing labels live in
  `@ocw/contracts` `hr/profile.ts`; the browser never decides completeness. Profile completeness never gates pay.
- **Who confirms:**
  - the person's own save in **My HR › Profile** is the person's confirmation (`via panel`);
  - an agent proposal (`ocw_hr_profile` with `propose`) is a `proposed` version plus an `hr.profile_confirm` card in the
    asker's DM, decided **only by the asker** (the person, or the manager who asked about someone); the confirmation
    stores exactly what the card listed;
  - a manager's panel edit is confirmed at once (`via manager`) and listed in the person's versions;
  - a proposal is confirmed at most once: a guard, and the partial unique index `hr_person_profile_confirms_uq
    (organization_id, confirms)` (IN-02, migration `20261208173310_hr_profile_confirms_uq`).
- **No lost updates** (WR-04): a confirmed version saved after a proposal makes it `profile_superseded`, checked under a
  per-person advisory lock; a save from a stale form (`baseVersionId` ≠ `currentVersionId`) answers 409
  `profile_changed`.
- **The onboarding conversation** (plan 07): on link, ONE welcome from the HR agent in the person's 1:1 DM lists the
  field labels still missing and offers **My HR › Profile** as the private way; the agent then asks field by field with
  `ocw_hr_profile` and the person confirms a summary card. Only the person's own confirmation tells the managers "Lina
  Sol's profile is complete" or "… is missing: Address, Phone" (labels, never values), or a fixed pointer where a
  non-manager also reads. **A person linked by hand through Edit gets no welcome**; managers fill Personal details or
  ask the person to use My HR › Profile.
- **Privacy.** Values only to the person and HR managers (RLS + lens + API); the agent tool is personal only in a 1:1
  DM; audit never carries values. **Accepted risk (D-22):** what a person types to the HR agent in the DM reaches the
  model provider, like any chat with a bot; My HR › Profile does not, and the welcome says so. Organizations that do not
  accept this use the panel only.
- **A manager reading someone else's profile taints the turn** (CR-01): a read of another person's profile that shows
  any value is claimed as untrusted output, so `ocw_hr_ask` is refused and proposals carry the tainted warning for the
  rest of the turn. The static tool flag stays `untrustedOutput: false`, because a static `true` would also taint the
  person's own reads and every onboarding proposal; the API is the authority.

### 3. The agenda (D-03, D-23, D-40, D-41, D-44, PD-11, PD-16)

- **It runs inside the 15-minute `hr.time_tick`** (`agendaPass`, after the 07.20 passes, same user-less transaction and
  settings lock), with the organization's local date and time.
- **Chase date** = min(route `chase_day` ?? organization `chaseDay`, the month's last day) at the organization's chase
  time (preset A: day 29, 09:00 Europe/Madrid). A route is chased from that date on within the period, so a missed tick
  still chases. Archived routes are skipped (IN-04).
- **Who is reminded, and only them:** each responsible person gets ONE DM listing only their unmarked rows of
  confirmed or paying months up to the current period: a funding pending or awaiting its rate → the payer; a funding
  sent → the intermediary; a payout pending → its operator (on a via-intermediary route only once the funding is
  received); `problem` counts as marked. Each recipient with a paid, unanswered payout of the chased pay run or the one
  before gets a reminder in their own DM. **Never a channel, never the team.**
- **Once per period:** `app.hr_agenda_runs` keys `chase:<period>:<routeId>:<userId>`, `receipt_reminder:<payoutId>`
  and `raise:<personId>:<ruleId>:<effectiveOn>`; each job re-reads its rows before posting. Without a live HR agent the
  pass writes ONE `no_agent` run and `hr.agenda_unposted { code: no_agent }` per period when there was work; a refused
  post is audited and never fails the job.
- **Raise proposals:** from `max(1, calcDay − raiseLeadDays)` (default 3) while the period's month is absent, draft or
  proposed and a live gated rule exists, each due step that needs approval becomes ONE turn-less `raise_step.approve`
  proposal (skipped when one is already pending), with its card in the managers' conversation when `summaryAudience`
  allows, else a fixed pointer. Audited `hr.raise_proposed`. An engine failure costs only that pass.
- **Nobody sets their own pay, by any path** (PD-16, CR-02): `hr/own-pay.ts` refuses with `own_record` (403, "You can't
  set your own pay. Another HR manager sets it: ask one of them to make this change.") inside the services themselves,
  so REST and confirmed cards both hit it: terms (and so a hire's terms and raise steps), inputs and invoices,
  adjustments, a person's raise rules and their disable, an ungated rule on a group the caller is in, one's own groups,
  and an import that names the caller's own person. Nobody unlinks or moves their own record, and nobody links their
  account to a record with pay, which closes "hire or import with terms, then link". Ids compare with the one
  `sameId` in `hr/access.ts` (case-insensitive; WR-05 also fixed raise dedupe and `hr.change` apply). **Accepted
  residual:** editing a group's ladder or default route (`PATCH /hr/groups/:id`) on a group the manager belongs to is
  not guarded; guarding it would deadlock a two-manager company where both managers are in every group.
- **Text from stored strings is inert:** every name in an agenda, onboarding or receipt sentence passes `safeText`
  (clipped + `inert`). `inert` escapes Markdown, collapses whitespace, escapes a leading list marker and breaks GFM
  literal autolinks (`://`, `www.`, `@`) with a word joiner (U+2060), because remark-gfm finds autolinks after escapes
  are resolved (WR-01, CR-03). One copy exists; a test fails on a second copy of `inert` or `sameId`.

### 4. Receipts (D-04, D-24, PD-10)

- When an operator marks a payout paid, `hr.receipt_notify { ask }` is always queued (the operator cannot read whether
  the person has an account); the user-less job asks nobody without one. A recipient with an account gets ONE
  `hr.payout_receipt` card in their 1:1 DM: "Did you receive 950.00 USD for January 2032?" **Yes / There is a
  problem**. Only the recipient decides.
- **Yes** → `received` (final). **There is a problem** → `problem` with an optional note (≤ 500) and an optional image
  (panel only: the recipient's own ready, unpurged upload sniffed as png, jpeg, webp or gif, never SVG; served inline
  with no-store, nosniff and a sandbox CSP, read through an HR route, never copied; WR-09). A problem opens a
  `receipt_problem` question to the route's operator and tells the managers (details only where `summaryAudience`
  allows); a problem may later become received. The panel answers the same open request.
- **The database decides who writes:** the recipient writes only the receipt columns on their own paid payout; the
  operator never writes them (07.19 WR-08 extended); payout and funding rows freeze `id` (IN-03).
- The month shows "received x of n" per route; the note never reaches My HR.

### 5. Excel (D-05, D-25, D-26, D-42, PD-01, PD-12, PD-13)

- **One new dependency** (PD-01): `exceljs` 4.4.0, exact, in `@ocw/api` only (MIT; legitimacy, publish date, integrity
  and no install script checked before install), with pnpm overrides `exceljs>unzipper: 0.12.5` and
  `exceljs>uuid: 11.1.1`. Assumption A1 held: the round trip and every cell-type test pass with both overrides, so both
  stay. The one moderate advisory left on an exceljs path is `glob <= 14.0.5` (GHSA-c6wh-w8c3-cv3g) via `archiver`, the
  streaming writer, which is never called; it is not overridden. Only the in-memory API (`xlsx.load(buffer)`,
  `xlsx.writeBuffer()`); never the streaming reader or writer, never a file path. Semgrep `ocw.exceljs-confined` and
  `ocw.exceljs-in-memory` enforce it.
- **Reading untrusted workbooks happens only in a bounded child** (`hr/import-worker.mjs`, run by `parseWorkbook`):
  `node --max-old-space-size=256 --permission` with read access only to itself and exceljs, no code generation from
  strings, an empty environment, a temporary cwd, stdin = the bytes, under `prlimit` on Linux; heap, RSS and time are
  bounded and at most two run at once (`busy`). The zip directory is checked before exceljs sees it (OOXML parts only,
  no encryption, no zip64, declared size ≤ 128 MiB). Cells come out as strings; formulas are never evaluated.
- **Upload** (D-42): the manager's own upload in their DM with the HR agent (attachment, 5 MiB), or, when that DM is
  refused (Bots off), a direct base64 body held in memory only. The routes check the user, the rate limit (10 a minute)
  and the manager before the body is read (WR-06). Only the file's sha256 and status are stored, never cells; the
  stored upload is deleted after apply or discard.
- **Mapping and preview:** columns are mapped by header text (templates saved per organization); concepts are mapped
  to base, bonus, deduction, adjustment, invoice or skip. `buildImportPreview` in contracts is pure and deterministic
  (integer minor units, explicit decimal separator). **Names are never matched silently:** a single exact normalised
  match is only a suggestion and every name needs an explicit choice (create, or an existing person). The preview is
  stored (≤ 1 MiB) with its sha256.
- **The HR agent explains the preview** from the server's own text (`importExplanation`: counts, periods and codes,
  never cell text), posted in the manager's DM through `hr.notify { import_preview }` only when the preview can be
  applied (no unresolved names, no errors) and only if it was not superseded (WR-02).
- **One Confirm applies it** in one audited lens transaction bound to the hash: still open, hash matches, nothing
  unresolved, not the caller's own record, never applied before, every id still exists, and no imported period already
  has a month (existing periods are skipped and listed, never merged).
- **What an import writes** (WR-03): people it creates (never invited, D-06), **terms only for the people it creates**
  (a matched person keeps their current terms and route; a stored preview that names terms for anyone else is refused
  `preview_changed`), and past months as **closed imported months**: `imported_at`, ledger `source = import`, no
  snapshot, confirmation 1. Build now and Reopen refuse them; they are history, never recomputed.
- **Export** (D-26, PD-13): `GET /hr/months/:period/export.xlsx`, managers only, 10 a minute, `cache-control:
  no-store`, audited `hr.month_exported { monthId, period }`. Built in-process from stored data (the month's stored
  output, or an imported month's ledger lines) with payouts and their receipt state. Amounts are numeric cells with a
  format per currency; **every text cell is an explicit string, never a formula**, so a hostile label reads back
  exactly; characters XML cannot carry are dropped.

### 6. The HR agent (D-07, D-27)

- **Fourteen tools:** ADR-0055's thirteen plus `ocw_hr_profile` (the own profile, or a manager's read of anyone; with
  `propose`, a profile proposal), with contracts in `hr-agent-channel.ts`, the plugin mirror and parity test, the tool
  guard and the turn-scoped list. `person.hire` travels inside `ocw_hr_propose.change`; the import explanation is not a
  tool. New refusals `profile_invalid` (with labels and closed codes) and `profile_no_fields`. The HR guidance tells the
  agent how to propose a hire and how to collect a profile; the audience rule of ADR-0054 is unchanged.

### 7. The panel (D-28, PD-14)

- **My HR › Profile** (the form, its state and a pending proposal to confirm); **Settings › Profile fields** (preset A,
  add, rename, require) and **Settings › Agenda** (raise lead days, chase day and time, the calculation time); a
  route's chase day; **People** shows onboarding status with Invite, Resend, Copy and Email it, and managers edit a
  profile; **People › Import** (upload → match columns → check → names → preview → Confirm); **Month › Export**;
  recipients' Yes / There is a problem in My HR and "received x of n" in Month. Hooks per surface, static-markup tests,
  both themes, 44 px targets, no sideways scroll at 390 px; the browser computes no amount or completeness.

### 8. Storage and audit (PD-17)

- **One additive migration** `20261208151805_hr_onboarding`: `hr_person_profile`, `hr_imports`, `hr_import_templates`,
  `hr_agenda_runs`, plus invitation columns on `hr_people`, `profile_fields` and `raise_lead_days` on `hr_settings`,
  `chase_day` on `hr_pay_routes`, receipt columns on `hr_payouts`, `imported_at` and `import_id` on `hr_months`, ledger
  source `import` and question kind `receipt_problem`; and `20261208173310_hr_profile_confirms_uq`. Profile rows belong
  to their person and the lens; imports and templates to the lens; every row carries `organization_id` and
  `rls-isolation.int.test.ts` covers the new tables across tenants. Queues: `hr.onboarding_start`,
  `hr.onboarding_notify`, `hr.receipt_notify`; `hr.time_notify` gains `chase`, `receipt_reminder`, `raise_due`;
  `hr.notify` gains `import_preview`.
- **Audit carries ids, kinds, counts and codes only:** `hr.person_hired`, `hr.invite_created`,
  `hr.invite_unavailable`, `hr.invite_emailed`, `hr.invite_revoked`, `hr.person_linked`, `hr.person_link_failed`,
  `hr.profile_saved`, `hr.profile_proposed`, `hr.onboarding_unposted`, `hr.receipt_recorded`, `hr.receipt_unposted`,
  `hr.agenda_unposted`, `hr.raise_proposed`, `hr.import_parsed`, `hr.import_previewed`, `hr.import_applied`,
  `hr.import_discarded`, `hr.import_unposted`, `hr.month_exported`. Never a profile value, email, note, file name,
  concept or header (Semgrep `ocw.hr-amounts-in-audit`, key list widened).

## Consequences

- **What people get.** A manager tells the HR agent about a hire and confirms one card; the person gets a `standard`
  invitation, and on sign-up a DM from the HR agent (or the private form) to fill in their details and confirm them.
  The managers are told when a profile is complete. On the chase day each payer, intermediary and operator gets one
  private reminder of what they still have to mark, and each recipient is asked whether the money arrived. History
  comes in from Excel through a preview the agent explains, and any month goes out as Excel.
- **History stays structural.** Profiles are versions, receipts are the recipient's own facts, imported months are
  closed and flagged, and every write is a confirmed proposal or the person's own action. AGENTS.md's HR row cites this
  record; CODEOWNERS already covers every new security-relevant path (the HR module including the import worker and
  own-pay guard, identity's accept hook, approvals, the database and Semgrep).
- **Configuration, not code:** profile fields, the raise lead days, the chase day and time (per organization and per
  route), and SMTP for Email it are settings; preset A only fills them.
- **Known limits.**
  - Someone who already has an account cannot accept an invitation; a manager links them by hand through Edit (no
    welcome DM is sent then).
  - The chase and reminders run with the tick's 15-minute precision.
  - Imported months are history only: never recomputed, rebuilt or reopened; an imported line carries no route.
  - Values typed to the HR agent in the DM reach the model provider (accepted, D-22); the panel is the private path.
  - A manager in every group can still edit those groups' ladders and default routes (accepted, so two managers can
    run a company together).
  - No payslips, contract e-signature or document storage beyond receipt images (an internal tool).

### Validation

By plan (07.21-01 … 07.21-18, `07.21-VALIDATION.md`): contracts unit and fast-check property tests for profiles, hire
and receipt shapes, the import normalisers and the preview builder; `hr-onboarding-schema.int.test.ts`,
`hr-schema.int.test.ts` and `rls-isolation.int.test.ts` on real PostgreSQL for the new tables, guards, frozen ids and
cross-tenant isolation; HR module integration suites (onboarding and invitations, invite integrity, profiles, own pay,
raise ids, receipts, agenda, imports, export) with hostile workbooks for the bounded reader; the agent-channel suites for
`ocw_hr_profile` (including the tainted manager read); the plugin parity test; web static-markup tests; and the CI-only
e2e `e2e/tests/hr-onboarding.spec.ts` (hire, invitation, sign-up, welcome, confirmed profile, receipt Yes, the private
chase driven by one superuser `hr.time_tick` insert into pg-boss, the export and the import) with 17 review screenshots
`0721-*` at 390 and 1440 px in both themes. No test uses the real network, a real login or a metered API; names, emails,
dates and amounts in fixtures are fictional. The owner reviews the `0721-*` screenshots.
