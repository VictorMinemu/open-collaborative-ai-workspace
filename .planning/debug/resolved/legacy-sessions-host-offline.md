---
status: resolved
trigger: "0.6.8-created teammate Work Zone sessions on Server-1 stay host_offline on staging after the device became bound (30 sessions, no checkout_admission, no checkout launch); fix b90b9fb18 should restart them fresh on hello but doesn't. Blocks promoting prod 0.6.8 -> 0.7.5."
created: 2026-12-28
updated: 2026-12-28
---

# Debug: 0.6.8 sessions stay host_offline after the device is bound

## Symptoms

- **Expected:** after a 0.6.8-paired service device (Server-1, `host_kind=service`) updates its runtime to 0.7 and
  becomes signed (`identity_state=bound`), every session created on 0.6.8 comes back on its next hello. Sessions with
  no recorded checkout restart on a fresh thread on the same project and keep their history (commit `b90b9fb18`,
  `apps/api/src/modules/work-session/service.ts` `onHello`, comment "A session launched before checkouts were
  recorded..."). Release gate boxes 3-4 in `docs/self-hosting/upgrade-0.6.8-to-0.7.md`.
- **Actual (staging, 2026-12-28):** on staging's Server-1 (device id prefix `01a1b142`, bound and online, seen
  every few seconds), 30 sessions created 2026-12-16..18 by teammates (creator != device owner) are still
  `host_offline`, `updated_at` 2026-12-20 (never touched since). All 30: `checkout_admission IS NULL`,
  `checkout_conflict IS NULL`, no `device_commands` row of kind `session.start` whose payload has
  `checkoutProjectId`. 11 have `runtime_session_id` set, 19 do not.
  The owner's own sessions on the same device are not stuck (owner: idle 7, archived 22, failed 12, completed 9).
- **Errors:** none known yet. Check API logs on staging for the device's hello.
- **Timeline:** the seed of staging was taken from production on 2026-12-21 during the failed 0.7.0 upgrade window
  (12-20), so these rows were already host_offline in the seed. Staging has since been redeployed many times (each
  API restart makes the device reconnect and send hello), including builds containing `b90b9fb18`, yet they never
  left host_offline.
- **Why it matters:** production (still 0.6.8) has 61 idle sessions on Server-1 updated in the last 7 days, mostly
  teammates'. The upgrade must not strand them as on 2026-12-20.

## Environment and access

- Staging host: `bash $S '<cmd>'` with
  `S=/private/tmp/claude-501/-Users-victor--t3-worktrees-Open-Collaborative-AI-Workspace-t3-f9b11da4/82c59621-32ec-4bdf-ae8c-da88f7ff79f8/scratchpad/ssh.sh`
  (root SSH; never print or copy the password the script exports).
- Staging DB (read-only diagnostics only): `docker compose -p ocw-staging exec -T postgres psql -U postgres -d ocw -c "..."`
  Tables: `app.work_sessions`, `app.devices`, `app.device_commands`, `app.work_prompts`, `app.projects`.
- Staging API logs: `docker compose -p ocw-staging logs --since 30m api`.
- Staging runtime on Server-1: Linux user `ocw-staging`, systemd user unit `ocw-runtime`
  (`sudo -u ocw-staging XDG_RUNTIME_DIR=/run/user/1001 systemctl --user ...`), home `/home/ocw-staging`.
- **Production (`/opt/ocw`, project `ocw`, user `ocw`) is off limits: read-only SELECTs at most, no restarts.**
- Code: worktree branch `fix/legacy-sessions-host-offline` from `origin/staging` (6a853529e). Hello handling:
  `apps/api/src/modules/work-session/service.ts` (`onHello`, around lines 3870-4040; `canResumeThread`,
  `launchedWithCheckout`, `restart`). Existing test: `apps/api/src/legacy-session-reopen.int.test.ts`.

## Constraints

- Do not mutate staging data by hand to "fix" rows, do not touch teammates' chats, never weaken a permission check,
  RLS policy or approval gate (e.g. ADR-0085 device-owner consent for teammates' sessions, ADR-0104/0110 identity).
  If the cause is that a permission/consent rule legitimately blocks these sessions, report it as a finding instead.
- Failing integration test first (real ephemeral PostgreSQL, never DB mocks), then the fix.
- Local checks only; do not push, open PRs or start CI.

## Current Focus

- bug_class: Bohrbug (deterministic: same rows, same state on every hello)
- known_pattern_candidate: none (knowledge-base.md has no host_offline / reattach / consent entry)
- decision (Víctor, 2026-12-28): grandfather 0.6.8 teammate sessions on the device's signed hello, no owner approval;
  expired-undecided requests come back; refused / withdrawn stay final; 0.7 sessions keep ADR-0085; audited; new ADR.
- plan:
  - marker: `work_sessions.created_at` < earliest `device.identity_bound` audit event of the session's device, and no
    `work_session.assigned` audit event for the session (audit is append-only for ocw_app: an extra row can only shrink
    the set, never widen it). Admission row absent, or `expired` with `decided_by IS NULL`, no grant, no first prompt,
    created after the session, same device/project/runtime/requester/owner.
  - schema (new drizzle migration, dated after 20270101095000): `work_session_admissions.grandfathered_at` + check;
    partial index on audit_events for the two marker actions.
  - functions (post-migrate.sql, re-applied after every migrate, so a migration-defined body would be overwritten):
    new `app.grandfather_work_session(uuid)`; `_work_session_binding` eligibility accepts a grandfathered activation.
  - API: `grandfatherSession` (admission.ts) in a savepoint: SQL row -> `sessionAdmission(launch)` must be allowed at
    that moment, else rolled back; one `work_admission.grandfathered` audit. Called from onHello (signed socket only)
    and from the creator's prompt on a non-archived legacy session (same rule, terminal 0.6.8 sessions).
- implemented: as planned, except `_work_session_binding` is unchanged. A grandfathered admission is recorded with
  revision 4, `decided_by` = owner and no grant, which the existing ADR-0085 eligibility already accepts; the function
  sits in a guarded `DO $grandfathered$` block at the end of post-migrate.sql (upgrade tests replay the file on schemas
  without the column).
- next_action: none (committed; archived). Staging end-to-end check after deploy.

reasoning_checkpoint:
  hypothesis: "resumeAdmitted restarts an approved session only when it has no provider thread or can prove it
    (canResumeThread). A 0.6.8 session never has a recorded checkout, so with a thread it can never prove it; the accept
    activates the admission and starts nothing, and the session stays host_offline until a later reconnect runs
    onHello's b90b9fb18 branch."
  confirming_evidence:
    - "legacy-teammate-reattach case 1 is red exactly at the wait for session.start after a 200 accept"
    - "the same case with runtime_session_id nulled gets the session.start immediately (differential)"
    - "onHello already applies the 0.6.8 rule (checkout_admission null and no start naming checkoutProjectId ->
      drop the thread, restart fresh); resumeAdmitted still has the pre-b90b9fb18 gate"
  falsification_test: "if, after applying the same legacy rule in resumeAdmitted, case 1 still gets no session.start, or
    a 0.7-launched session (checkout recorded) also loses its thread on approval, the hypothesis or the fix is wrong"
  fix_rationale: "share onHello's rule in one helper and call it from resumeAdmitted: a thread that can never be proved
    is dropped and restart() runs (which re-checks sessionAdmission == allowed). 0.7 launches keep the thread parked."
  blind_spots: "real 0.7 daemon vs FakeDevice recovery peer; codex sessions (same rule, not exercised); a session whose
    accept lands while another start is pending (unchanged early return)"
  candidate_causes:
    - "code: resumeAdmitted gate predates b90b9fb18 (confirmed)"
    - "data: approval accepted on a stale connection, so missingOn mismatches (ruled out: same connection in the test,
      and the differential run restarts with the same missingOn)"
    - "config/consent: ADR-0085 one-decision expiry (separate, confirmed, causes the 30 staging rows; not changed)"
  and_gate: "for the 30 staging rows no: expiry alone strands them. For production after a timely approval, yes:
    B alone keeps every approved teammate session that ran a turn parked until another reconnect."
- (answered 2026-12-28: commit fix B; grandfather 0.6.8 sessions, see decision above)

## Evidence

- timestamp: 2026-12-28T13:25Z
  checked: staging `app.devices` for 01a1b142
  found: host_kind=service, identity_state=bound, key_generation=1, online (last_seen 13:23:59, connection set).
  implication: the device side is healthy; the hello reaches the API.

- timestamp: 2026-12-28T13:26Z
  checked: staging `work_session_admissions` joined to Server-1 sessions, grouped by status / owner / admission state
  found: all 30 host_offline teammate sessions have exactly one admission row, state `expired` (version 1, revision 2,
  intent NULL, never decided). Created 2026-12-21 05:23:11 (audit `work_admission.pending`), expired 2026-12-22
  06:07:32 (audit `work_admission.expired`, one maintenance tick). 9 other teammate sessions got the same request in
  the same second and were accepted by the device owner (05:36..14:52 on 12-21) -> `activated`: 3 now idle, 6 failed.
  Owner sessions have no admission row (not required) and are not stuck.
  implication: the device owner was asked about 39 legacy teammate sessions on the first 0.7 hello; 30 went unanswered
  for 24 h and expired.

- timestamp: 2026-12-28T13:30Z
  checked: `onHello` (service.ts 3897-3921), `sessionAdmission` (admission.ts 496-544), SQL `app.work_session_consent`,
  `app._work_session_binding`, `app.request_work_reattachment` (post-migrate.sql 9640-9950)
  found: consent `missing` is true only when there is no admission row, or the row is pending/accepted/promoting with
  `_reattach`. An expired row (intent erased) gives required=true, missing=false, eligible=false -> "blocked". onHello
  then only pushes a cursor and `continue`s; `requestReattachment` runs only for "legacy". The request function upserts
  only while the row is pending, and `work_session_admissions` is unique per (organization_id, session_id), so no new
  request can ever be opened. The b90b9fb18 fresh-restart branch is never reached for these sessions.
  implication: an unanswered reattachment request strands a 0.6.8 teammate session in host_offline permanently.

- timestamp: 2026-12-28T13:35Z
  checked: whether "expiry is final" is designed. ADR-0085 Decision; SQL comment on `request_work_reattachment`;
  `requestReattachment` docstring; host-grants.int.test.ts "a terminal legacy session requests owner review..."
  found: ADR-0085: "Refusal, withdrawal and expiry erase intent and permanently preclude activation." SQL: "can request
  one decision on an old session ... without renewing the deadline, changing scope or asking twice." The test asserts a
  rejected reattachment stays rejected and prompts keep answering 409. `work_session_admissions` is unique per session.
  implication: the permanent park after expiry is the ADR-0085 consent rule as designed, not a code slip. Changing it
  (re-ask after an expiry nobody decided) is an ADR-level consent decision, not a bug fix.

- timestamp: 2026-12-28T13:38Z
  checked: staging, the 9 approved (activated) teammate sessions: device_commands + last_error
  found: each got a `session.start` within ~10 ms of the owner's accept (resumeAdmitted -> restart worked; they had no
  provider thread then). 2 failed `mode_not_allowed` (05:36/05:41), 4 failed `checkout_unavailable` (14:52, 16:30;
  symlinked projects, fixed later by PR #135), 3 are idle. No start ever named `checkoutProjectId` (0.6.8 shape).
  implication: approval does bring a thread-less 0.6.8 session back; those failures are older, already-fixed causes.

- timestamp: 2026-12-28T13:40Z
  checked: owner-facing surface for reattachment requests (apps/web settings/device-host-consent.tsx, approvals inbox,
  notices)
  found: pending requests are listed only in Settings > Devices > "Session requests" on the device; no notice, no
  approvals-inbox item. 24 h window.
  implication: explains why 30 of 39 went unanswered on staging; the same will happen on production unless the owner is
  told to approve them in that panel within 24 h of the first signed hello.

- timestamp: 2026-12-28T13:41Z
  checked: existing b90b9fb18 test `apps/api/src/legacy-session-reopen.int.test.ts`
  found: covers only the device owner's own session (admin creates it on their device): release-gate box 4. Box 3
  (a teammate's 0.6.8 session) has no test. Baseline run: 1 passed (24.8 s).
  implication: the teammate path (consent + approval + fresh thread) was never exercised end to end.

- timestamp: 2026-12-28T13:55Z
  checked: new `apps/api/src/modules/work-session/legacy-teammate-reattach.int.test.ts`, case "an unanswered request
  expires and every later reconnect keeps the session parked" (0.6.8-shaped teammate session, signed recovery peer
  reconnects with `sessions: []`, request expired through `expireAdmissions`, two more reconnects)
  found: PASSES on the current code: status host_offline, request `expired`, no command to the device, one start in
  history, the teammate's prompt answers 409.
  implication: exact local reproduction of the staging state; the permanent park is current (designed) behaviour.

- timestamp: 2026-12-28T13:57Z
  checked: same file, case "after the owner approves it, starts fresh on the same project at once"
  found: RED. After reconnect the request is pending and nothing runs (correct). After the owner's accept (200,
  admission `activated`) no `session.start` reaches the device: `timed out waiting for frame` at the
  `core.device.command("session.start", id)` line.
  implication: approval of a 0.6.8 teammate session with a provider thread does not bring it back.

- timestamp: 2026-12-28T13:59Z
  checked: differential experiment (temporary, reverted): same case with `runtime_session_id` set to null before accept
  found: the `session.start` arrives immediately after accept (no resume id, no `checkoutProjectId`, as every restart).
  implication: the only blocker is `resumeAdmitted`'s `!s.runtimeSessionId || canResumeThread` gate: b90b9fb18 taught
  onHello to drop an unprovable 0.6.8 thread but not the approval path. The session waits for the next reconnect.

- timestamp: 2026-12-28T14:10Z
  checked: fix applied (helper `forgetUnprovableThread`, used by onHello and resumeAdmitted); new file + reopen test
  found: legacy-teammate-reattach 2/2 and legacy-session-reopen 1/1 pass; apps/api `tsc --noEmit` clean; biome clean.
  implication: approval now starts a 0.6.8 teammate session fresh at once; onHello behaviour unchanged.

- timestamp: 2026-12-28T14:05Z (local 09:02)
  checked: marker data, staging + production (read-only SELECTs)
  found: staging Server-1 `device.identity_bound` (intent upgrade, via legacy_token) at 2026-12-21 05:23:10.77; every
  teammate session on it was created before that (30 host_offline/expired, 9 activated, 13 completed, 3 failed with no
  row); none has a `work_session.assigned` event. Production is pure 0.6.8 (no admission table, no identity columns, no
  identity/admission audit rows): 61 idle + 13 completed + 3 failed teammate sessions on its service host, none
  assigned. ADR numbers 0137/0138 are taken and a local branch holds 0139 (shared document folders) and migration
  20270101096000_session_copies.
  implication: "created before the device's first `device.identity_bound`" separates every 0.6.8 session from 0.7 ones
  on real data; the "never assigned" exclusion costs nothing in production. Use ADR-0140.

- timestamp: 2026-12-28T14:10Z (local 09:03)
  checked: new cases in legacy-teammate-reattach.int.test.ts on the current tree (no grandfathering yet)
  found: 7 red, 4 green. Red for the expected reasons: no-request and expired cases time out waiting for
  `session.start` (the owner is asked instead); late-refusal / changed-hands / access cases fail on the missing
  `grandfathered_at` column; the creator's prompt on a finished 0.6.8 session answers 409; cross-tenant fails on the
  missing `app.grandfather_work_session` (run alone). Green (must stay green): refused, withdrawn, 0.7 draft, 0.7 launch
  keeps its thread parked.
  implication: the cases reproduce the decision's gap; implement.

- timestamp: 2026-12-28T15:10Z
  checked: first implementation (binding eligibility extended for grandfathered rows) against the focused set
  found: 397 pass, 8 fail, all in upgrade.int.test.ts: "column r.grandfathered_at does not exist". That test replays
  post-migrate prefixes, split at markers, on older schemas; a column reference inside `_work_session_binding` breaks
  every replay before the new migration.
  implication: keep `_work_session_binding` unchanged; record the grandfathered row with revision 4 and decided_by =
  owner so the existing eligibility accepts it; put the new function in a guarded block at the end of the file; tie
  the shape with the `admission_grandfathered_ck` check.

- timestamp: 2026-12-28T15:40Z
  checked: final design, legacy-teammate-reattach (12 cases) + upgrade.int.test.ts; mutations M1-M7
  found: 68/68 pass. Every mutation killed: M1 drop `decided_by IS NULL` (late refusal fails); M2 drop the assigned
  exclusion (changed hands fails); M3 `<>` for `<` on the predates test (5 fail); M4 drop the tenant filter
  (cross-tenant + take-back fail); M5 drop the live access recheck (access case fails); M6 drop creator-only
  (cross-tenant fails); M7 revision a.revision+1 instead of 4 (4 fail). Files restored after each.
  implication: each clause of the rule is load-bearing and tested.

- timestamp: 2026-12-28T16:05Z
  checked: focused integration rerun on the final tree (28 files: work-session suites, admission, host grants, checkout,
  recovery, lifecycle, upgrade, legacy reopen/reattach)
  found: 28 files, 405 tests passed. apps/api and packages/db `tsc --noEmit` clean; biome clean on touched files
  (only pre-existing infos in app.ts and the usual snapshot.json size note).
  implication: ready for cached `pnpm verify`.

## Eliminated

- hypothesis: the hello loop never selects the 30 sessions (device filter, `only`, inventory)
  evidence: they are `host_offline` (in ACTIVE_STATES) on the hello's device; the loop reaches the consent check and
  returns there ("blocked"). Reproduced locally: the expired case reaches the same state through the same path.
  timestamp: 2026-12-28T13:30Z
- hypothesis: b90b9fb18's fresh-restart branch is wrong or not deployed
  evidence: the branch is correct and covered (legacy-session-reopen passes), but it sits after the consent `continue`,
  which these rows never pass. The 9 approved sessions on staging did restart.
  timestamp: 2026-12-28T13:38Z
- hypothesis: device identity not bound / legacy token peer
  evidence: Server-1 is `bound`, generation 1, online; the requests were created at all (the SQL requires `bound`).
  timestamp: 2026-12-28T13:25Z

## Resolution

- root_cause: (1) ADR-0085 asked the owner once per 0.6.8 teammate session on the device's first signed hello; on
  staging 30 of 39 requests expired unanswered and expiry is final, so `work_session_consent` answered "blocked" and
  onHello skipped the b90b9fb18 restart forever. (2) Bug B: `resumeAdmitted` kept the pre-b90b9fb18 gate, so even an
  approved 0.6.8 session with a provider thread stayed host_offline until the next reconnect.
- fix: (B) `forgetUnprovableThread` shared by onHello and resumeAdmitted. (Decision, ADR-0140) a teammate's session
  created before its device's earliest `device.identity_bound` audit event, never assigned, on an ordinary folder, not
  archived, with no admission or an expired one nobody decided, is admitted unasked on the signed hello (or its
  creator's prompt on a finished one) by `app.grandfather_work_session`, recorded as an owner acceptance (activated,
  revision 4, decided_by owner, `grandfathered_at`), rolled back unless today's `sessionAdmission` allows the launch,
  audited once as `work_admission.grandfathered`. Migration 20270101095500_grandfathered_admissions (column, check,
  partial audit index). 0.7 sessions, refusals, withdrawals and late decisions unchanged.
- oracle_type: specified (Víctor's decision 2026-12-28 and upgrade guide release gate box 3)
- verification:
  - signal original-repro: 7 of 12 cases red before the grandfathering (no request / expired -> owner asked instead;
    prompt on finished session 409); 12/12 green after. PASS
  - signal revert: fix B revert -> approval case fails (earlier evidence). PASS
  - signal mutation: M1-M7 on the SQL rule and the live recheck all killed; fix B helper mutation killed. PASS
  - signal regression: focused 28 files / 405 tests pass; `pnpm verify` (cached; cold in this worktree, 0 reused):
    lint ok, typecheck ok, guard ok, 2649 files / 30571 tests passed, 25 skipped, exit 0. PASS
  - signal scope: `_work_session_binding`, RLS, grants and 0.7 consent unchanged; the new function is SECURITY DEFINER,
    EXECUTE only to ocw_app, filtered to the caller's tenant and (with a user) the creator only. PASS
  - changed existing assertions: legacy-teammate-reattach "unanswered request expires ... stays parked" -> now parked
    until the session predates identity, then fresh start; "after the owner approves it" -> now a changed-hands session
    (assigned audit row). No refusal, withdrawal, 0.7, revocation or cross-tenant assertion loosened.
  - pending: staging end to end after deploy (the 30 sessions should restart on Server-1's next hello).
  - guardrail_verdict: accepted
- commits: ce3957243 feat(db), 6613ad992 fix(api), ef30f5fb2 docs
- files_changed: [packages/db/src/schema/app.ts, packages/db/sql/post-migrate.sql,
  packages/db/drizzle/20270101095500_grandfathered_admissions/migration.sql,
  packages/db/drizzle/20270101095500_grandfathered_admissions/snapshot.json, apps/api/src/upgrade.int.test.ts,
  apps/api/src/modules/work-session/admission.ts, apps/api/src/modules/work-session/routes.ts,
  apps/api/src/modules/work-session/service.ts,
  apps/api/src/modules/work-session/legacy-teammate-reattach.int.test.ts,
  docs/adr/0140-sessions-from-before-host-consent.md, docs/self-hosting/upgrade-0.6.8-to-0.7.md, AGENTS.md]
